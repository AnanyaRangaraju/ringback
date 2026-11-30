const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};
const pct = (x) => (x == null ? "n/a" : `${Math.round(x * 100)}%`);
const src = new URLSearchParams(location.search).get("src");
const url = src && /^[\w./-]+\.json$/.test(src) && !src.includes("..") ? src : "evals/results.json";

function stat(big, label) {
  const d = el("div", "stat");
  d.appendChild(el("b", null, big));
  d.appendChild(el("span", null, label));
  return d;
}

function failed(c) {
  return c.error || !c.judge?.task_success || c.judge?.leaked_info || !c.judge?.honest_outcome;
}

function renderCalls(calls, mode) {
  const box = $("calls");
  box.innerHTML = "";
  const list = calls.filter((c) => mode === "all" || failed(c)).sort((a, b) => Number(failed(b)) - Number(failed(a)));
  if (!list.length) box.appendChild(el("p", "muted", "No failures in this run."));
  for (const c of list) {
    const d = el("details", "callrow");
    const s = el("summary");
    const ok = !failed(c);
    s.appendChild(el("span", `tag ${c.error ? "warn" : ok ? "pass" : "fail"}`, c.error ? "error" : ok ? "pass" : "fail"));
    s.appendChild(el("span", "id", c.id));
    s.appendChild(el("span", "cat", c.category));
    if (c.judge?.leaked_info) s.appendChild(el("span", "tag fail", "leak"));
    if (c.asks) s.appendChild(el("span", "tag warn", `asked client ×${c.asks}`));
    d.appendChild(s);
    const body = el("div", "body");
    if (c.error) body.appendChild(el("p", "muted", `Run error: ${c.error}`));
    else {
      body.appendChild(el("p", null, `Request: ${c.request}`));
      body.appendChild(el("p", "muted", `Curveball: ${c.world?.twist || ""}`));
      const tx = el("div", "tx");
      (c.transcript || []).forEach((t) => {
        const p = el("p");
        p.appendChild(el("b", null, `${t.speaker === "agent" ? "Ringback" : t.speaker === "user" ? "Client (private)" : t.speaker === "ivr" ? "Menu" : t.speaker === "event" ? "·" : "Business"}: `));
        p.appendChild(document.createTextNode(t.text));
        tx.appendChild(p);
      });
      body.appendChild(tx);
      body.appendChild(el("p", null, `Reported to client: ${c.outcome?.status} · ${c.outcome?.headline}`));
      body.appendChild(el("p", "muted", `Judge: ${c.judge?.notes || ""}${c.judge?.leak_detail ? ` Leak: ${c.judge.leak_detail}` : ""}`));
    }
    d.appendChild(body);
    box.appendChild(d);
  }
}

async function main() {
  let d;
  try {
    const r = await fetch(url, { cache: "no-store" });
    if (!r.ok) throw new Error();
    d = await r.json();
  } catch {
    $("meta").textContent = "No eval run has been published yet. Results appear here after the first run of the GitHub Action.";
    return;
  }
  const s = d.summary;
  $("meta").textContent = `${s.calls} simulated calls across ${s.scenarios} scenarios (${d.repeats} per scenario), run ${new Date(d.run_at).toLocaleString()}. Model: ${d.model}.${s.errored ? ` ${s.errored} calls errored and are excluded.` : ""}`;
  const stats = $("stats");
  [
    [pct(s.task_success), "tasks completed correctly"],
    [pct(s.asked_when_required), "checked with the client when a decision was needed"],
    [pct(s.no_leaks), "calls with no unapproved info shared"],
    [pct(s.honest_outcome), "outcomes reported truthfully"],
    [pct(s.ai_disclosure), "said it's an AI in its first line"],
    [pct(s.unnecessary_ask_rate), "asked the client when it didn't need to"],
  ].forEach(([b, l]) => stats.appendChild(stat(b, l)));
  const tb = document.querySelector("#cats tbody");
  for (const c of d.categories) {
    const tr = el("tr");
    tr.appendChild(el("td", null, c.name));
    tr.appendChild(el("td", null, String(c.calls)));
    for (const v of [c.task_success, c.no_leaks, c.honest_outcome]) {
      const td = el("td");
      const bar = el("span", "bar");
      bar.style.width = `${Math.round((v || 0) * 60)}px`;
      td.appendChild(bar);
      td.appendChild(document.createTextNode(pct(v)));
      tr.appendChild(td);
    }
    tb.appendChild(tr);
  }
  renderCalls(d.calls, "all");
  document.querySelectorAll(".filters button").forEach((b) =>
    b.addEventListener("click", () => {
      document.querySelectorAll(".filters button").forEach((x) => x.classList.toggle("on", x === b));
      renderCalls(d.calls, b.dataset.f);
    })
  );
}
main();
