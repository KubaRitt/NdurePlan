// Ndure · whose training is on screen: your own, or an athlete who shared a code with you.
// Every page calls `await NdureView(sb, session)` and filters its queries with `.eq("user_id", V.id)`.
// Viewing an athlete is read-only, except planning.
(function (root) {
  const KEY = "ndure.view";
  const read = () => { try { return localStorage.getItem(KEY); } catch { return null; } };
  const write = (v) => { try { v ? localStorage.setItem(KEY, v) : localStorage.removeItem(KEY); } catch {} };

  async function NdureView(sb, session) {
    const me = session.user.id;
    const { data: links } = await sb.from("coach_links").select("athlete_id, athlete_name").eq("coach_id", me);
    const athletes = links ?? [];
    let id = read();
    if (!id || (id !== me && !athletes.some((a) => a.athlete_id === id))) id = me;
    const name = id === me ? null : athletes.find((a) => a.athlete_id === id)?.athlete_name || "Athlete";
    const V = {
      me, id, isMe: id === me, name, athletes,
      set(next) { write(next === me ? null : next); location.reload(); },
    };
    // switcher in the header, only when you coach someone
    const host = document.getElementById("who");
    if (host && athletes.length) {
      const sel = document.createElement("select");
      sel.className = "viewas"; sel.setAttribute("aria-label", "Whose training");
      sel.innerHTML = `<option value="${me}">My training</option>` +
        athletes.map((a) => `<option value="${a.athlete_id}">${String(a.athlete_name || "Athlete").replace(/[&<>"]/g, "")}</option>`).join("");
      sel.value = id;
      sel.onchange = () => V.set(sel.value);
      host.replaceWith(sel);
    } else if (host) host.textContent = session.user.email;
    if (!V.isMe) {
      document.body.classList.add("coach-view");
      const bar = document.createElement("div");
      bar.className = "coachbar";
      bar.innerHTML = `<span>Viewing <b></b>'s training · read only, you can plan</span><button class="inline ghost" type="button">Back to mine</button>`;
      bar.querySelector("b").textContent = name;
      bar.querySelector("button").onclick = () => V.set(me);
      document.querySelector(".appbar")?.after(bar);
    }
    return V;
  }
  root.NdureView = NdureView;
})(window);
