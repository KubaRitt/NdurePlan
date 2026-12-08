// Ndure · shared: sport families + linking diary sessions to Garmin activities
// deno-lint-ignore-file no-explicit-any

export type Family = "run" | "bike" | "swim" | "ski" | "strength" | "walk" | "other";

// Garmin activityType.typeKey → family
export function familyFromGarmin(typeKey: string | null | undefined): Family | null {
  const k = (typeKey ?? "").toLowerCase();
  if (!k) return null;
  // only cross-country / backcountry skiing counts as ski; downhill (resort) skiing and snowboarding go to other
  if (/snowboard/.test(k)) return "other";
  if (/cross_country|backcountry|skate_ski|classic_ski|roller_ski|biathlon|skimo|ski_tour/.test(k)) return "ski";
  if (/ski/.test(k)) return "other";
  if (/run|orienteer|track/.test(k)) return "run";
  if (/cycl|bik|ride|bmx/.test(k)) return "bike";
  if (/swim/.test(k)) return "swim";
  if (/strength|hiit|cardio|yoga|pilates|fitness|boulder|climb|crossfit|mobility|breathwork/.test(k)) return "strength";
  if (/walk|hik|mountaineer/.test(k)) return "walk";
  return "other";
}

// Free diary text (any language) → family. Null when unclear.
export function familyFromText(...words: (string | null | undefined)[]): Family | null {
  const t = words.filter(Boolean).join(" ").toLowerCase();
  if (!t.trim()) return null;
  const rules: [Family, RegExp][] = [
    ["ski", /ski|lyž|lyz|skate|klasik|classic|roller|kolečk|kolieck|skid|langlauf|běžk|bezk/],
    ["run", /run|běh|beh|klus|jog|\bob\b|orient|löp|lop|trail|fartlek|dráha|draha|track|treadmill|pás\b/],
    ["bike", /bike|kolo|cycl|cykl|mtb|gravel|trenažér|trenazer|zwift|spinning|cykel/],
    ["swim", /swim|plav|bazén|bazen|sim\b|simning/],
    ["strength", /strength|posil|gym|síla|sila|core|hiit|kruhov|crossfit|yoga|jóga|joga|stretch|protah|mobil|kettle|styrk/],
    ["walk", /walk|chůze|chuze|hike|túra|tura|vandr|procház|prochaz|promenad/],
  ];
  for (const [f, re] of rules) if (re.test(t)) return f;
  return null;
}

const minutesOfDay = (hhmm: string | null | undefined) => {
  if (!hhmm) return null;
  const m = /^(\d{1,2}):(\d{2})/.exec(hhmm);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};

function score(s: any, a: any, si: number, ai: number): number {
  let sc = 0;
  if (s.family && a.family) {
    if (s.family !== a.family) return -100;
    sc += 10;
  }
  const sm = minutesOfDay(s.start_time);
  const am = a.start_local ? minutesOfDay(String(a.start_local).slice(11, 16)) : null;
  if (sm != null && am != null) sc += Math.max(-10, 10 - Math.abs(sm - am) / 15);
  if (s.duration_min && a.duration_s) {
    const rel = Math.abs(s.duration_min * 60 - a.duration_s) / Math.max(s.duration_min * 60, 1);
    sc += Math.max(-8, 8 - 16 * rel);
  }
  if (s.distance_km && a.distance_m) {
    const rel = Math.abs(s.distance_km * 1000 - Number(a.distance_m)) / Math.max(s.distance_km * 1000, 1);
    sc += Math.max(-6, 6 - 12 * rel);
  }
  sc -= 2 * Math.abs(si - ai); // prefer written order = chronological order
  return Math.round(sc * 10) / 10;
}

// Re-link every session on the given dates. Manual links are kept.
export async function matchDates(admin: any, userId: string, dates: string[]) {
  if (!dates.length) return { linked: 0, unmatched: 0 };
  const [{ data: sessions }, { data: acts }] = await Promise.all([
    admin.from("diary_sessions").select("id,date,ord,family,start_time,duration_min,distance_km,activity_id,match_status")
      .eq("user_id", userId).in("date", dates),
    admin.from("garmin_activities").select("activity_id,date,family,start_local,duration_s,distance_m")
      .eq("user_id", userId).in("date", dates),
  ]);
  let linked = 0, unmatched = 0;
  const updates: any[] = [];
  for (const date of dates) {
    const ss = (sessions ?? []).filter((s: any) => s.date === date).sort((a: any, b: any) => a.ord - b.ord);
    const aa = (acts ?? []).filter((a: any) => a.date === date)
      .sort((a: any, b: any) => String(a.start_local).localeCompare(String(b.start_local)));
    const taken = new Set(ss.filter((s: any) => s.match_status === "manual" && s.activity_id).map((s: any) => String(s.activity_id)));
    const free = ss.filter((s: any) => s.match_status !== "manual");
    const pairs: { s: any; a: any; sc: number }[] = [];
    free.forEach((s: any, si: number) =>
      aa.forEach((a: any, ai: number) => {
        if (taken.has(String(a.activity_id))) return;
        const sc = score(s, a, si, ai);
        if (sc > -50) pairs.push({ s, a, sc });
      })
    );
    pairs.sort((x, y) => y.sc - x.sc);
    const usedS = new Set<string>(), usedA = new Set<string>(taken);
    for (const p of pairs) {
      if (usedS.has(p.s.id) || usedA.has(String(p.a.activity_id))) continue;
      usedS.add(p.s.id); usedA.add(String(p.a.activity_id));
      updates.push({ id: p.s.id, activity_id: p.a.activity_id, match_status: "auto", match_score: p.sc });
      linked++;
    }
    for (const s of free) if (!usedS.has(s.id)) {
      updates.push({ id: s.id, activity_id: null, match_status: "none", match_score: null });
      unmatched++;
    }
  }
  for (const u of updates) {
    const { id, ...rest } = u;
    await admin.from("diary_sessions").update(rest).eq("id", id).eq("user_id", userId);
  }
  return { linked, unmatched };
}

export const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
export const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });
