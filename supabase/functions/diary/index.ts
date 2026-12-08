// Ndure · diary edge function
// Import a training diary from the JSON the diary prompt produces,
// store days + sessions and link sessions to Garmin activities.
// deno-lint-ignore-file no-explicit-any
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import { cors, familyFromText, json, matchDates } from "../_shared/match.ts";

const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const TAGS = ["sick", "sore", "injury", "travel", "race", "rest", "altitude", "heat"];

const num = (v: unknown, lo: number, hi: number) => {
  const n = typeof v === "string" ? Number(v.replace(",", ".")) : Number(v);
  return v == null || v === "" || !Number.isFinite(n) || n < lo || n > hi ? null : n;
};
const str = (v: unknown, max = 4000) => (v == null ? "" : String(v)).slice(0, max);
const hhmm = (v: unknown) => {
  const m = /^(\d{1,2})[:.](\d{2})/.exec(String(v ?? ""));
  return m && Number(m[1]) < 24 && Number(m[2]) < 60 ? `${m[1].padStart(2, "0")}:${m[2]}` : null;
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  const { data: { user } } = await admin.auth.getUser((req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, ""));
  if (!user) return json({ error: "Not signed in" }, 401);

  let body: any;
  try { body = await req.json(); } catch { return json({ error: "Invalid JSON" }, 400); }

  const diary: any = body.diary;
  if (!diary || !Array.isArray(diary.days)) return json({ error: "Expected { days: [...] }" }, 400);

  const dayRows: any[] = [], sessRows: any[] = [];
  for (const d of diary.days.slice(0, 400)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(d?.date))) continue;
    const sessions = Array.isArray(d.sessions) ? d.sessions : [];
    const hasContent = d.feel != null || (d.tags ?? []).length || str(d.note).trim() || sessions.length || str(d.unparsed).trim();
    if (!hasContent) continue;
    dayRows.push({
      user_id: user.id, date: d.date,
      feel: num(d.feel, 1, 5) != null ? Math.round(num(d.feel, 1, 5)!) : null,
      feel_raw: d.feel_raw == null ? null : str(d.feel_raw, 100),
      tags: (Array.isArray(d.tags) ? d.tags : []).map((t: unknown) => String(t).toLowerCase()).filter((t: string) => TAGS.includes(t)),
      note: str(d.note), unparsed: str(d.unparsed),
      updated_at: new Date().toISOString(),
    });
    sessions.slice(0, 20).forEach((s: any, i: number) => {
      sessRows.push({
        user_id: user.id, date: d.date, ord: i,
        sport_raw: str(s.sport_raw, 200), sport_guess: s.sport_guess ? str(s.sport_guess, 60) : null,
        family: familyFromText(s.sport_guess, s.sport_raw),
        start_time: hhmm(s.start),
        duration_min: num(s.duration_min, 0, 2000), distance_km: num(s.distance_km, 0, 1000),
        rpe: num(s.rpe, 1, 10) != null ? Math.round(num(s.rpe, 1, 10)!) : null,
        pain: num(s.pain, 0, 10) != null ? Math.round(num(s.pain, 0, 10)!) : null,
        pain_where: s.pain_where ? str(s.pain_where, 200) : null,
        structure: s.structure ? str(s.structure, 1000) : null,
        note: str(s.note),
      });
    });
  }
  if (!dayRows.length) return json({ error: "No days with content found" }, 400);

  const dates = dayRows.map((r) => r.date);
  const { error: e1 } = await admin.from("days").upsert(dayRows, { onConflict: "user_id,date" });
  if (e1) return json({ error: e1.message }, 500);
  // Re-importing a day replaces its sessions
  await admin.from("diary_sessions").delete().eq("user_id", user.id).in("date", dates);
  if (sessRows.length) {
    const { error: e2 } = await admin.from("diary_sessions").insert(sessRows);
    if (e2) return json({ error: e2.message }, 500);
  }
  const m = await matchDates(admin, user.id, dates);
  return json({
    ok: true, days: dayRows.length, sessions: sessRows.length, ...m,
    from: dates.slice().sort()[0], to: dates.slice().sort().at(-1),
  });
});
