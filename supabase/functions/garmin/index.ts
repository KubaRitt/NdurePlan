// Ndure · garmin edge function
// Every call must come from a signed-in user (JWT verified by Supabase).
// The user's Garmin Personal API key is stored server-side only and never returned.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import { cors, familyFromGarmin, json, matchDates } from "../_shared/match.ts";
import { lapsFromZip } from "../_shared/fitlaps.ts";

const TOKEN_URL =
  "https://personal.connectapi.garmin.com/personalapitoken-service/personal-api/personal-api-key/token";
const API = "https://personal.connectapi.garmin.com";

const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

async function mintToken(userId: string, key: string) {
  const r = await fetch(TOKEN_URL, { method: "POST", headers: { Authorization: `ApiKey ${key}` } });
  const text = await r.text();
  if (!r.ok) return { ok: false, status: r.status, body: text.slice(0, 2000) };
  const ct = r.headers.get("content-type") ?? "";
  let parsed: unknown = undefined;
  try { parsed = JSON.parse(text); } catch { /* not JSON */ }

  // Accept: raw token text, a JSON string, or an object with a token field (top level or nested one deep)
  let token: string | undefined;
  let ttl: number | undefined;
  const pick = (o: Record<string, unknown>) => {
    for (const k of ["access_token", "accessToken", "token", "bearerToken", "jwt"]) if (typeof o[k] === "string") return o[k] as string;
  };
  if (typeof parsed === "string") token = parsed;
  else if (parsed && typeof parsed === "object") {
    const o = parsed as Record<string, unknown>;
    token = pick(o);
    for (const v of Object.values(o)) if (!token && v && typeof v === "object") token = pick(v as Record<string, unknown>);
    const e = Number(o.expires_in ?? o.expiresIn);
    if (e > 0) ttl = e;
  } else if (text.trim() && !/\s/.test(text.trim())) token = text.trim();

  if (!token) {
    const shape = parsed && typeof parsed === "object" ? Object.keys(parsed as object) : typeof parsed;
    return { ok: false, status: r.status, body: "Could not find a token in Garmin's response", content_type: ct, bytes: text.length, shape, headers: [...r.headers.keys()] };
  }
  // JWT? read its exp claim
  if (!ttl) {
    try {
      const seg = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
      const p = JSON.parse(atob(seg + "=".repeat((4 - (seg.length % 4)) % 4)));
      if (p.exp) ttl = p.exp - Math.floor(Date.now() / 1000);
    } catch { /* not a JWT */ }
  }
  ttl = ttl && ttl > 0 ? ttl : 86400;
  const expires_at = new Date(Date.now() + Math.max(60, ttl - 300) * 1000).toISOString(); // refresh 5 min early
  const fields = { format: typeof parsed === "object" ? "json-object" : typeof parsed === "string" ? "json-string" : "plain-text", content_type: ct };
  await admin.from("garmin_credentials").update({ access_token: token, token_expires_at: expires_at }).eq("user_id", userId);
  return { ok: true, token, expires_at, fields };
}

// Fetch one activity's track, workout steps and watch laps from Garmin and save them in activity_streams
async function saveActivity(userId: string, token: string, id: number, keep: any) {
  const g = async (path: string) => {
    const r = await fetch(API + path, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" }, redirect: "manual" });
    if (!r.ok) throw new Error(`${path.split("?")[0]} → HTTP ${r.status}`);
    return r.json();
  };
  let series: Record<string, unknown> | null = keep?.series ?? null;
  let workout: unknown = keep?.workout ?? null;
  if (!series) {
    let d: any;
    try { d = await g(`/activity-service/activity/${id}/details?maxChartSize=12000&maxPolylineSize=0`); }
    catch (e) { return { error: String(e) }; }
    const rows: any[] = d?.activityDetailMetrics ?? [];
    const ix: Record<string, number> = Object.fromEntries((d?.metricDescriptors ?? []).map((m: any) => [m.key, m.metricsIndex]));
    const col = (k: string, dec: number) => {
      const i = ix[k];
      if (i == null) return null;
      const f = 10 ** dec;
      const out = rows.map((r) => { const v = r?.metrics?.[i]; return v == null || !Number.isFinite(v) ? null : Math.round(v * f) / f; });
      return out.some((v) => v != null) ? out : null;
    };
    let t = col("sumDuration", 1) ?? col("sumElapsedDuration", 1);
    if (!t) {
      const ts = col("directTimestamp", 0);
      if (ts && ts[0] != null) t = ts.map((x) => (x == null ? null : Math.round((x - ts[0]!) / 100) / 10));
    }
    series = {
      t, hr: col("directHeartRate", 0), v: col("directSpeed", 2), gap: col("directGradeAdjustedSpeed", 2),
      d: col("sumDistance", 1), p: col("directPower", 0), e: col("directElevation", 1), cad: col("directRunCadence", 0),
    };
    for (const k of Object.keys(series)) if (series[k] == null) delete series[k];
    if (!series.t) {
      // nothing to chart (e.g. manual entry): save an empty marker so it isn't fetched again
      await admin.from("activity_streams").upsert({ user_id: userId, activity_id: id, series: {}, workout: null, laps: [], fetched_at: new Date().toISOString() });
      return { series: {}, workout: null, laps: [], laps_error: "No detailed track" };
    }
    try {
      const w = await g(`/activity-service/activity/${id}/workouts`);
      if (Array.isArray(w) && w[0]) workout = {
        name: w[0].workoutName ?? null, sport: w[0].sport ?? null,
        steps: (w[0].steps ?? []).map((s: any) => ({
          i: s.stepIndex, intensity: s.intensity, type: s.durationType, value: s.durationValue,
          target: s.targetValue, notes: s.notes, exercise: s.exerciseName,
        })),
      };
    } catch { /* no structured workout */ }
  }
  let laps: unknown = null, laps_error: string | null = null;
  try {
    const zr = await fetch(`${API}/download-service/files/activity/${id}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/x-zip-compressed" }, redirect: "follow",
    });
    if (zr.ok) laps = lapsFromZip(new Uint8Array(await zr.arrayBuffer())) ?? [];
    else laps_error = `Activity file → HTTP ${zr.status}`;
  } catch (e) { laps_error = "Could not read the activity file: " + String((e as Error).message ?? e); }
  await admin.from("activity_streams").upsert({ user_id: userId, activity_id: id, series, workout, laps, fetched_at: new Date().toISOString() });
  return { series, workout, laps, laps_error };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);

  // Identify the caller from their own JWT
  const auth = req.headers.get("Authorization") ?? "";
  const { data: { user }, error: authErr } = await admin.auth.getUser(auth.replace(/^Bearer\s+/i, ""));
  if (authErr || !user) return json({ error: "Not signed in" }, 401);

  let body: Record<string, unknown> = {};
  try { body = await req.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
  const action = String(body.action ?? "");

  if (action === "save_key") {
    const key = String(body.key ?? "").trim();
    if (key.length < 10 || key.length > 4000) return json({ error: "That doesn't look like a key" }, 400);
    const { error } = await admin.from("garmin_credentials").upsert({
      user_id: user.id, api_key: key, access_token: null, token_expires_at: null, updated_at: new Date().toISOString(),
    });
    if (error) return json({ error: error.message }, 500);
    return json({ ok: true });
  }

  const { data: cred } = await admin.from("garmin_credentials")
    .select("api_key, access_token, token_expires_at, updated_at").eq("user_id", user.id).maybeSingle();

  if (action === "status") {
    return json({
      has_key: !!cred,
      key_saved_at: cred?.updated_at ?? null,
      token_valid_until: cred?.token_expires_at && new Date(cred.token_expires_at) > new Date() ? cred.token_expires_at : null,
    });
  }

  if (action === "delete_key") {
    await admin.from("garmin_credentials").delete().eq("user_id", user.id);
    return json({ ok: true });
  }

  if (!cred) return json({ error: "No Garmin key saved yet" }, 400);

  if (action === "token") {
    const t = await mintToken(user.id, cred.api_key);
    return json(t.ok ? { ok: true, expires_at: t.expires_at, response_fields: t.fields } : t, t.ok ? 200 : 502);
  }

  if (action === "get") {
    // Test any Garmin GET endpoint. Only https Garmin hosts are allowed.
    let url: URL;
    try { url = new URL(String(body.url ?? "")); } catch { return json({ error: "Invalid URL" }, 400); }
    if (url.protocol !== "https:" || !(url.hostname === "garmin.com" || url.hostname.endsWith(".garmin.com")))
      return json({ error: "Only https://*.garmin.com URLs are allowed" }, 400);

    let token = cred.access_token as string | null;
    if (!token || !cred.token_expires_at || new Date(cred.token_expires_at) <= new Date()) {
      const t = await mintToken(user.id, cred.api_key);
      if (!t.ok) return json({ step: "token", ...t }, 502);
      token = t.token!;
    }
    const started = Date.now();
    const r = await fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" }, redirect: "manual" });
    const ct = r.headers.get("content-type") ?? "";
    const text = await r.text();
    let parsed: unknown = undefined;
    if (ct.includes("json")) { try { parsed = JSON.parse(text); } catch { /* raw */ } }
    return json({
      status: r.status, ms: Date.now() - started, content_type: ct, bytes: text.length,
      body: parsed ?? text.slice(0, 20000),
    });
  }

  // Valid Garmin token for this user (minted when missing or expired)
  const ensureToken = async () => {
    let token = cred.access_token as string | null;
    if (!token || !cred.token_expires_at || new Date(cred.token_expires_at) <= new Date()) {
      const t = await mintToken(user.id, cred.api_key);
      if (!t.ok) return { error: t };
      token = t.token!;
      cred.access_token = token; cred.token_expires_at = t.expires_at;
    }
    return { token };
  };

  if (action === "streams") {
    // One activity: second-by-second track, watch laps (.FIT) and workout steps. Served from
    // activity_streams when saved; otherwise fetched from Garmin and saved.
    const id = Number(body.activity_id);
    if (!Number.isSafeInteger(id) || id <= 0) return json({ error: "activity_id required" }, 400);
    const { data: own } = await admin.from("garmin_activities").select("activity_id")
      .eq("user_id", user.id).eq("activity_id", id).maybeSingle();
    if (!own) return json({ error: "Unknown activity" }, 404);
    const { data: cached } = await admin.from("activity_streams").select("series, workout, laps")
      .eq("user_id", user.id).eq("activity_id", id).maybeSingle();
    if (cached && cached.laps && !body.refresh) return json({ ok: true, cached: true, ...cached });
    const tk = await ensureToken();
    if (tk.error) return json({ step: "token", ...tk.error }, 502);
    const r = await saveActivity(user.id, tk.token!, id, body.refresh ? null : cached);
    return r.error ? json({ error: r.error }, 502) : json({ ok: true, cached: false, ...r });
  }

  if (action === "prefetch") {
    // Save track + laps for every activity in a date range that isn't saved yet.
    // Works for ~45 s per call; the app calls again while `remaining` > 0.
    const iso = /^\d{4}-\d{2}-\d{2}$/;
    const from = String(body.from ?? ""), to = String(body.to ?? "");
    if (!iso.test(from) || !iso.test(to) || from > to) return json({ error: "from/to must be YYYY-MM-DD" }, 400);
    const [{ data: acts }, { data: saved }] = await Promise.all([
      admin.from("garmin_activities").select("activity_id").eq("user_id", user.id).gte("date", from).lte("date", to).order("date", { ascending: false }),
      admin.from("activity_streams").select("activity_id, laps").eq("user_id", user.id),
    ]);
    const have = new Set((saved ?? []).filter((r: any) => r.laps).map((r: any) => String(r.activity_id)));
    const todo = (acts ?? []).map((a: any) => a.activity_id).filter((x: any) => !have.has(String(x)));
    const total = (acts ?? []).length;
    if (!todo.length) return json({ ok: true, saved: 0, remaining: 0, total });
    const tk = await ensureToken();
    if (tk.error) return json({ step: "token", ...tk.error }, 502);
    const deadline = Date.now() + 45_000;
    let done = 0, failed = 0, i = 0;
    const worker = async () => {
      while (i < todo.length && Date.now() < deadline) {
        const id = todo[i++];
        const r = await saveActivity(user.id, tk.token!, Number(id), null).catch((e) => ({ error: String(e) }));
        if ((r as any).error) failed++; else done++;
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    return json({ ok: true, saved: done, failed, remaining: todo.length - done - failed, total });
  }

  if (action === "sync") {
    // Pull activities + HRV + resting HR + sleep for a date range, then re-link diary sessions
    const iso = /^\d{4}-\d{2}-\d{2}$/;
    const from = String(body.from ?? ""), to = String(body.to ?? "");
    if (!iso.test(from) || !iso.test(to) || from > to) return json({ error: "from/to must be YYYY-MM-DD" }, 400);
    const dates: string[] = [];
    for (let d = new Date(from + "T00:00:00Z"); d <= new Date(to + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + 1))
      dates.push(d.toISOString().slice(0, 10));
    if (dates.length > 62) return json({ error: "Sync at most 62 days at a time" }, 400);

    let token = cred.access_token as string | null;
    if (!token || !cred.token_expires_at || new Date(cred.token_expires_at) <= new Date()) {
      const t = await mintToken(user.id, cred.api_key);
      if (!t.ok) return json({ step: "token", ...t }, 502);
      token = t.token!;
    }
    const g = async (path: string) => {
      const r = await fetch(API + path, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" }, redirect: "manual" });
      if (!r.ok) throw new Error(`${path.split("?")[0]} → HTTP ${r.status}`);
      return r.json();
    };
    const warnings: string[] = [];

    // Activities (paged)
    const acts: any[] = [];
    try {
      for (let start = 0; start < 1000; start += 100) {
        const page = await g(`/activitylist-service/activities/search/activities?start=${start}&limit=100&startDate=${from}&endDate=${to}`);
        if (!Array.isArray(page) || !page.length) break;
        acts.push(...page);
        if (page.length < 100) break;
      }
    } catch (e) { return json({ error: String(e) }, 502); }
    const actRows = acts
      .filter((a) => a.activityId && a.startTimeLocal)
      .map((a) => ({
        user_id: user.id,
        activity_id: a.activityId,
        date: String(a.startTimeLocal).slice(0, 10),
        start_local: String(a.startTimeLocal).replace(" ", "T"),
        name: a.activityName ?? null,
        sport_key: a.activityType?.typeKey ?? null,
        family: familyFromGarmin(a.activityType?.typeKey),
        duration_s: a.duration != null ? Math.round(a.duration) : null,
        distance_m: a.distance ?? null,
        avg_hr: a.averageHR != null ? Math.round(a.averageHR) : null,
        max_hr: a.maxHR != null ? Math.round(a.maxHR) : null,
        elev_m: a.elevationGain ?? null,
        load: a.activityTrainingLoad ?? null,
        aerobic_te: a.aerobicTrainingEffect ?? null,
        raw: a,
        synced_at: new Date().toISOString(),
      }));
    if (actRows.length) {
      const { error } = await admin.from("garmin_activities").upsert(actRows);
      if (error) return json({ error: error.message }, 500);
    }

    // Daily health
    const health: Record<string, Record<string, unknown>> = {};
    const put = (d: string, k: string, v: unknown) => {
      if (v == null || !dates.includes(d)) return;
      (health[d] ??= {})[k] = v;
    };
    try {
      const h = await g(`/hrv-service/hrv/daily/${from}/${to}`);
      for (const s of h?.hrvSummaries ?? []) { put(s.calendarDate, "hrv", s.lastNightAvg); put(s.calendarDate, "hrv_status", s.status); }
    } catch (e) { warnings.push(String(e)); }
    try {
      const s = await g(`/usersummary-service/v2/dailysummaries?startDate=${from}&endDate=${to}`);
      for (const d of s?.data ?? []) put(d.calendarDate, "rhr", d.heartRate?.restingValue);
    } catch (e) { warnings.push(String(e)); }
    for (let i = 0; i < dates.length; i += 7) {
      await Promise.all(dates.slice(i, i + 7).map(async (d) => {
        try {
          const s = await g(`/sleep-service/sleep/dailySleep?date=${d}`);
          const dto = s?.dailySleepDTO ?? s;
          put(d, "sleep_s", dto?.sleepTimeSeconds);
          put(d, "sleep_score", dto?.sleepScores?.overall?.value ?? null);
        } catch { /* no sleep recorded that night */ }
      }));
    }
    const healthRows = Object.entries(health).map(([date, v]) => ({ user_id: user.id, date, ...v, updated_at: new Date().toISOString() }));
    if (healthRows.length) {
      const { error } = await admin.from("days").upsert(healthRows, { onConflict: "user_id,date" });
      if (error) warnings.push(error.message);
    }

    const m = await matchDates(admin, user.id, dates);
    return json({ ok: true, activities: actRows.length, health_days: healthRows.length, ...m, warnings });
  }

  if (action === "relink") {
    // Re-run automatic matching for a date range without calling Garmin
    const from = String(body.from ?? ""), to = String(body.to ?? "");
    const { data } = await admin.from("diary_sessions").select("date").eq("user_id", user.id).gte("date", from).lte("date", to);
    const dates = [...new Set((data ?? []).map((r: any) => r.date))] as string[];
    return json({ ok: true, ...(await matchDates(admin, user.id, dates)) });
  }

  return json({ error: "Unknown action" }, 400);
});
