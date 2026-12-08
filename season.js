// Ndure · training year on the dashboard: Monday–Sunday weeks and 4-week cycles from the season start,
// volume as time or km, split by HR zone or by sport, with an earlier season to compare.
// Km leaves out "other" (and strength has no km). Zone time is second by second from activity_metrics.tiz.
(function (root) {
  const ZK = ["easy", "ap1", "ap2", "ap3", "nm", "none"];
  const ZL = { easy: "Easy", ap1: "AP1", ap2: "AP2", ap3: "AP3", nm: "NM", none: "No HR zone" };
  const ZC = { easy: "var(--z-easy)", ap1: "var(--z-ap1)", ap2: "var(--z-ap2)", ap3: "var(--z-ap3)", nm: "var(--z-nm)", none: "var(--z-none)" };
  const FK = ["run", "ski", "bike", "swim", "walk", "strength", "other"];
  const FL = { run: "Run", ski: "Ski", bike: "Bike", swim: "Swim", walk: "Walk", strength: "Strength", other: "Other" };
  const FC = (f) => `var(--${f})`;
  const NO_KM = new Set(["other", "strength"]);

  const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
  const monday = (d) => addDays(d, -((d.getDay() + 6) % 7));
  const hm = (s) => { s = Math.round((s || 0) / 60); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };
  const fmtKm = (m) => (m / 1000).toFixed(m >= 100000 ? 0 : 1);
  const dm = (d) => `${d.getDate()}.${d.getMonth() + 1}.`;
  const niceStep = (x) => { const p = 10 ** Math.floor(Math.log10(x || 1)), f = x / p; return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p; };

  function NdureSeason({ sb, V, M, el, today, onProgress }) {
    const st = { group: "week", unit: "t", split: "zone", season: null, compare: 1 };
    let md = "11-02", cache = {}, cur = null;

    const seasonStart = (y) => { const [m, d] = md.split("-").map(Number); return new Date(y, m - 1, d); };
    const seasonOf = (d) => (d >= seasonStart(d.getFullYear()) ? d.getFullYear() : d.getFullYear() - 1);
    const label = (y) => `${y}/${String((y + 1) % 100).padStart(2, "0")}`;

    // every activity and diary-only session of one season, by day
    async function loadSeason(y) {
      if (cache[y]) return cache[y];
      const s0 = seasonStart(y), s1 = addDays(seasonStart(y + 1), -1), from = ymd(monday(s0)), to = ymd(s1 > today ? today : s1);
      const [a, s] = await Promise.all([
        sb.from("garmin_activities").select("activity_id,date,family,sport_key,duration_s,distance_m").eq("user_id", V.id).gte("date", from).lte("date", to),
        sb.from("diary_sessions").select("date,family,duration_min,distance_km").eq("user_id", V.id).gte("date", from).lte("date", to).is("activity_id", null),
      ]);
      const acts = a.data ?? [];
      const m = acts.length ? await M.ensure(acts, onProgress) : {};
      const items = [];
      for (const x of acts) {
        const t = x.duration_s || 0, f = x.family || "other", km = NO_KM.has(f) ? 0 : Number(x.distance_m) || 0;
        const tiz = m[x.activity_id]?.tiz || {};
        const z = { easy: tiz.easy || 0, ap1: tiz.ap1 || 0, ap2: tiz.ap2 || 0, ap3: tiz.ap3 || 0, nm: tiz.nm || 0 };
        const zs = z.easy + z.ap1 + z.ap2 + z.ap3 + z.nm;
        z.none = Math.max(0, t - zs); // strength, no HR, stops
        items.push({ date: x.date, f, t, km, z });
      }
      for (const x of s.data ?? []) {
        const t = (Number(x.duration_min) || 0) * 60, f = x.family || "other";
        if (t <= 0 && !x.distance_km) continue;
        items.push({ date: x.date, f, t, km: NO_KM.has(f) ? 0 : (Number(x.distance_km) || 0) * 1000, z: { easy: 0, ap1: 0, ap2: 0, ap3: 0, nm: 0, none: t } });
      }
      return (cache[y] = { y, start: s0, w0: monday(s0), items, hasData: items.length > 0 });
    }

    // weeks (or 4-week cycles) of a season → totals per zone and per sport, time and km
    function periods(S) {
      const len = st.group === "week" ? 7 : 28;
      const end = addDays(seasonStart(S.y + 1), -1);
      const n = Math.ceil(((end - S.w0) / 864e5 + 1) / len);
      const P = Array.from({ length: n }, (_, i) => ({
        i, from: addDays(S.w0, i * len), to: addDays(S.w0, i * len + len - 1),
        t: 0, km: 0, n: 0, zt: Object.fromEntries(ZK.map((k) => [k, 0])), zk: Object.fromEntries(ZK.map((k) => [k, 0])),
        ft: Object.fromEntries(FK.map((k) => [k, 0])), fk: Object.fromEntries(FK.map((k) => [k, 0])),
      }));
      for (const it of S.items) {
        const i = Math.floor((new Date(it.date + "T00:00") - S.w0) / 864e5 / len);
        const p = P[i]; if (!p) continue;
        p.t += it.t; p.km += it.km; p.n++;
        p.ft[it.f] += it.t; p.fk[it.f] += it.km;
        const zsum = ZK.reduce((a, k) => a + it.z[k], 0) || 1;
        for (const k of ZK) { p.zt[k] += it.z[k]; p.zk[k] += (it.km * it.z[k]) / zsum; } // km split by time share
      }
      return P;
    }

    const val = (p) => (st.unit === "t" ? p.t / 3600 : p.km / 1000);
    const parts = (p) => {
      if (st.split === "zone") return ZK.map((k) => ({ k, c: ZC[k], l: ZL[k], v: st.unit === "t" ? p.zt[k] / 3600 : p.zk[k] / 1000 }));
      return FK.filter((k) => !(st.unit === "km" && NO_KM.has(k))).map((k) => ({ k, c: FC(k), l: FL[k], v: st.unit === "t" ? p.ft[k] / 3600 : p.fk[k] / 1000 }));
    };
    const fmtV = (v) => (st.unit === "t" ? hm(v * 3600) + " h" : v.toFixed(1) + " km");
    const plabel = (p) => (st.group === "week" ? `W${p.i + 1}` : `C${p.i + 1}`);

    function chart(P, C, upto, isCur) {
      const box = el.querySelector(".s-chart"), W = box.clientWidth || 800, H = 240;
      const pl = 40, pr = 8, pt = 12, pb = 34, iw = W - pl - pr, ih = H - pt - pb, N = P.length;
      const hi = Math.max(1e-9, ...P.map(val), ...(C || []).map(val)), step = niceStep(hi / 4), top = Math.ceil(hi / step) * step;
      const slot = iw / N, bw = Math.max(2, slot * (C ? 0.62 : 0.72)), X = (i) => pl + slot * i + (slot - bw) / 2, Y = (v) => pt + ih - (ih * v) / top;
      let g = "";
      for (let v = 0; v <= top + 1e-9; v += step) g += `<line x1="${pl}" x2="${pl + iw}" y1="${Y(v)}" y2="${Y(v)}" stroke="var(--line-2)"/><text x="${pl - 6}" y="${Y(v) + 3}" text-anchor="end">${st.unit === "t" ? Math.round(v) + " h" : Math.round(v)}</text>`;
      const every = Math.max(1, Math.ceil(30 / slot));
      P.forEach((p, i) => {
        if (i % every === 0) g += `<text x="${X(i) + bw / 2}" y="${H - 18}" text-anchor="middle">${plabel(p)}</text><text x="${X(i) + bw / 2}" y="${H - 6}" text-anchor="middle" class="d">${dm(p.from)}</text>`;
        if (p.from > today) g += `<rect x="${X(i)}" y="${pt + ih - 2}" width="${bw}" height="2" fill="var(--line)"/>`;
        let y = pt + ih;
        const ps = parts(p).filter((x) => x.v > 0);
        ps.forEach((x, j) => {
          const h = (ih * x.v) / top; y -= h;
          g += `<rect class="b" data-i="${i}" x="${X(i).toFixed(1)}" y="${y.toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(0, h - (j < ps.length - 1 && h > 3 ? 1 : 0)).toFixed(1)}" rx="${j === ps.length - 1 ? 2 : 0}" fill="${x.c}"/>`;
        });
        if (C && C[i]) { const cv = val(C[i]); if (cv > 0) g += `<path d="M${(X(i) - 2).toFixed(1)},${Y(cv).toFixed(1)}h${(bw + 4).toFixed(1)}" stroke="var(--text)" stroke-width="2" stroke-linecap="round"/>`; }
        if (i === upto && isCur) g += `<line x1="${X(i) + bw + (slot - bw) / 2}" x2="${X(i) + bw + (slot - bw) / 2}" y1="${pt}" y2="${pt + ih}" stroke="var(--faint)" stroke-dasharray="3 3"/><text x="${X(i) + bw + (slot - bw) / 2 + 4}" y="${pt + 8}" class="d">today</text>`;
      });
      box.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Volume per ${st.group}">${g}${P.map((_, i) => `<rect x="${pl + slot * i}" y="0" width="${slot}" height="${pt + ih}" fill="transparent" data-h="${i}"/>`).join("")}</svg><div class="tip"></div>`;
      const svg = box.querySelector("svg"), tip = box.querySelector(".tip");
      svg.onpointermove = (e) => {
        const t = e.target.closest("[data-h]"); if (!t) return;
        const i = +t.dataset.h, p = P[i], r = svg.getBoundingClientRect(), sx = W / r.width;
        svg.querySelectorAll(".b").forEach((b) => (b.style.opacity = +b.dataset.i === i ? 1 : 0.45));
        const ps = parts(p).filter((x) => x.v > 0), tot = val(p) || 1;
        tip.innerHTML = `<b>${plabel(p)} · ${dm(p.from)}–${dm(p.to)}</b><br>${hm(p.t)} h · ${fmtKm(p.km)} km · ${p.n}×<br>` +
          ps.map((x) => `<i style="background:${x.c}"></i>${x.l}: ${fmtV(x.v)} <span class="z">${Math.round((100 * x.v) / tot)} %</span>`).join("<br>") +
          (C && C[i] ? `<br><span class="z">${label(st.compare_y)}: ${fmtV(val(C[i]))}</span>` : "");
        tip.style.left = Math.max(100, Math.min(r.width - 100, (X(i) + bw / 2) / sx)) + "px"; tip.classList.add("on");
      };
      svg.onpointerleave = () => { tip.classList.remove("on"); svg.querySelectorAll(".b").forEach((b) => (b.style.opacity = 1)); };
    }

    // stacked mini bar for the table
    const mini = (p, kind) => {
      const ps = (kind === "zone" ? ZK.map((k) => [ZC[k], ZL[k], p.zt[k]]) : FK.map((k) => [FC(k), FL[k], p.ft[k]])).filter((x) => x[2] > 0);
      const tot = ps.reduce((a, x) => a + x[2], 0);
      return tot ? `<span class="mb">${ps.map(([c, l, v]) => `<i style="flex:${v};background:${c}" title="${l} ${hm(v)} h · ${Math.round((100 * v) / tot)} %"></i>`).join("")}</span>` : "";
    };

    function table(P, C, upto, isCur) {
      const rows = P.slice(0, upto + 1).reverse().filter((p) => p.n || p.i === upto);
      const sum = (k) => P.reduce((a, p) => a + p[k], 0);
      const seasonT = sum("t"), seasonKm = sum("km"), weeks = Math.max(1, (upto + 1) * (st.group === "week" ? 1 : 4));
      const tz = Object.fromEntries(ZK.map((k) => [k, P.reduce((a, p) => a + p.zt[k], 0)]));
      const tf = Object.fromEntries(FK.map((k) => [k, P.reduce((a, p) => a + p.ft[k], 0)]));
      const all = { t: seasonT, km: seasonKm, n: sum("n"), zt: tz, ft: tf };
      const cmpCell = (p) => { if (!C) return ""; const c = C[p.i]; if (!c || !val(c)) return `<td class="mute">–</td>`; const d = Math.round((100 * (val(p) - val(c))) / val(c)); return `<td class="${d >= 0 ? "up" : "down"}">${d >= 0 ? "+" : ""}${d} %</td>`; };
      el.querySelector(".s-sum").innerHTML = `
        <div><b>${hm(seasonT)}</b><span>hours this season</span></div>
        <div><b>${fmtKm(seasonKm)}</b><span>km (no "other")</span></div>
        <div><b>${hm(seasonT / weeks)}</b><span>h per week</span></div>
        <div><b>${fmtKm(seasonKm / weeks)}</b><span>km per week</span></div>
        <div class="wide"><span class="lab">Zones</span>${mini(all, "zone")}</div>
        <div class="wide"><span class="lab">Sports</span>${mini(all, "sport")}</div>`;
      el.querySelector(".s-tbl").innerHTML = `<thead><tr><th>${st.group === "week" ? "Week" : "Cycle"}</th><th>Time</th><th>Km</th><th>Run km</th><th>Ski km</th><th class="w">Zones (time)</th><th class="w">Sports (time)</th>${C ? `<th>vs ${label(st.compare_y)}</th>` : ""}</tr></thead>
        <tbody>${rows.map((p) => `<tr${p.i === upto && isCur ? ' class="cur"' : ""}><td><b>${plabel(p)}</b><small>${dm(p.from)}–${dm(p.to)}</small></td><td>${hm(p.t)}</td><td>${fmtKm(p.km)}</td><td>${fmtKm(p.fk.run)}</td><td>${fmtKm(p.fk.ski)}</td><td class="w">${mini(p, "zone")}</td><td class="w">${mini(p, "sport")}</td>${cmpCell(p)}</tr>`).join("")}</tbody>`;
    }

    function legend() {
      const items = st.split === "zone" ? ZK.map((k) => [ZC[k], ZL[k]]) : FK.filter((k) => !(st.unit === "km" && NO_KM.has(k))).map((k) => [FC(k), FL[k]]);
      el.querySelector(".s-leg").innerHTML = items.map(([c, l]) => `<span><i class="sq" style="background:${c}"></i>${l}</span>`).join("") +
        (st.compare ? `<span><i style="background:var(--text);height:2px"></i>${label(st.compare_y)} same ${st.group === "week" ? "week" : "cycle"}</span>` : "") +
        (st.unit === "km" && st.split === "zone" ? `<span class="mute">km split by time in zone</span>` : "");
    }

    async function render() {
      const y = st.season, S = await loadSeason(y);
      st.compare_y = y - st.compare;
      const Cs = st.compare ? await loadSeason(st.compare_y) : null;
      const P = periods(S), C = Cs && Cs.hasData ? periods(Cs) : null;
      if (st.compare && !C) el.querySelector(".s-note").textContent = `No data for ${label(st.compare_y)}.`;
      else el.querySelector(".s-note").textContent = "";
      const len = st.group === "week" ? 7 : 28;
      const upto = Math.min(P.length - 1, Math.floor((Math.min(+today, +P[P.length - 1].to) - S.w0) / 864e5 / len));
      // current season: show to 4 weeks past today; older seasons: all of it
      const shown = y === seasonOf(today) ? P.slice(0, Math.min(P.length, upto + (st.group === "week" ? 5 : 2))) : P;
      el.querySelector(".s-title").textContent = `Training year ${label(y)} · from ${S.start.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" })}`;
      const isCur = y === seasonOf(today);
      chart(shown, C, upto, isCur); table(P, C, upto, isCur); legend();
    }

    function controls() {
      const cy = seasonOf(today), ys = [0, 1, 2, 3, 4].map((k) => cy - k);
      const seg = (name, opts, v) => `<div class="seg" data-s="${name}">${opts.map(([k, l]) => `<button data-v="${k}" class="${String(k) === String(v) ? "on" : ""}">${l}</button>`).join("")}</div>`;
      el.querySelector(".s-ctrl").innerHTML =
        `<select class="s-sel" data-s="season" aria-label="Season">${ys.map((y) => `<option value="${y}" ${y === st.season ? "selected" : ""}>${label(y)}</option>`).join("")}</select>` +
        `<select class="s-sel" data-s="compare" aria-label="Compare with">${[[0, "No comparison"], [1, "vs 1 year ago"], [2, "vs 2 years ago"], [3, "vs 3 years ago"]].map(([k, l]) => `<option value="${k}" ${k === st.compare ? "selected" : ""}>${l}</option>`).join("")}</select>` +
        seg("group", [["week", "Weeks"], ["cycle", "4-week cycles"]], st.group) +
        seg("unit", [["t", "Time"], ["km", "Km"]], st.unit) +
        seg("split", [["zone", "Zones"], ["sport", "Sports"]], st.split);
      el.querySelectorAll(".s-ctrl .seg").forEach((s) => (s.onclick = (e) => { const b = e.target.closest("button"); if (!b) return; st[s.dataset.s] = b.dataset.v; controls(); render(); }));
      el.querySelectorAll(".s-ctrl select").forEach((s) => (s.onchange = () => { st[s.dataset.s] = Number(s.value); render(); }));
    }

    return {
      async start(zones) {
        md = /^\d{2}-\d{2}$/.test(zones?.season_start || "") ? zones.season_start : "11-02";
        cache = {}; st.season = seasonOf(today);
        controls(); await render();
      },
      redraw() { if (st.season != null) render(); },
    };
  }
  root.NdureSeason = NdureSeason;
})(window);
