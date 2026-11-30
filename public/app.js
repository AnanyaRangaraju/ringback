// Ringback front end: voice in/out, the call loop, and the UI.
import { SAMPLE, agentIndex, businessIndex } from "./sample-call.js";

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const params = new URLSearchParams(location.search);

// ======================================================================
// State
// ======================================================================
const S = {
  mode: "live", // "live" | "sample"
  runId: 0, // bumps on every reset so stale async work stops
  request: "",
  answers: [],
  plan: null,
  worldPromise: null,
  world: null,
  transcript: [],
  trace: [],
  startedAt: 0,
  decisions: 0,
  agentTurns: 0,
  ended: false,
};
let soundOn = true;

// ======================================================================
// Audio: voices (Web Speech) and phone sounds (Web Audio)
// ======================================================================
const synth = window.speechSynthesis;
let voices = [];
function loadVoices() {
  voices = synth ? synth.getVoices() : [];
}
if (synth) {
  loadVoices();
  synth.onvoiceschanged = loadVoices;
}
function pickVoice(who) {
  const en = voices.filter((v) => /^en(-|_)/i.test(v.lang));
  const prefs =
    who === "agent"
      ? ["Google US English", "Samantha", "Microsoft Aria", "Microsoft Jenny", "Ava", "Allison", "Karen"]
      : ["Google UK English Male", "Daniel", "Microsoft Guy", "Microsoft Ryan", "Alex", "Fred", "Rishi"];
  for (const p of prefs) {
    const v = en.find((x) => x.name.includes(p));
    if (v) return v;
  }
  return who === "agent" ? en[0] : en[1] || en[0];
}

// Hooks used only when recording the demo video (window.RB_REC is injected by the recorder).
const REC = window.RB_REC || null;
function recLog(type, data) {
  if (REC) REC.log.push({ type, t: performance.timeOrigin + performance.now(), ...data });
}

function speak(text, who) {
  if (!text) return Promise.resolve();
  if (REC) {
    const ms = REC.durations[text] ?? 600 + text.split(/\s+/).length * 330;
    recLog("speak", { text, who });
    return sleep(ms + 250);
  }
  const words = text.split(/\s+/).length;
  const estimate = 900 + words * 380;
  if (!soundOn || !synth) return sleep(Math.min(estimate, 5200));
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (!done) {
        done = true;
        resolve();
      }
    };
    const u = new SpeechSynthesisUtterance(text);
    const v = pickVoice(who);
    if (v) u.voice = v;
    u.rate = who === "agent" ? 1.06 : 1.0;
    u.pitch = who === "agent" ? 1.08 : who === "ivr" ? 0.95 : 0.9;
    u.onend = finish;
    u.onerror = finish;
    synth.cancel();
    synth.speak(u);
    setTimeout(finish, estimate * 1.8 + 2500); // Chrome sometimes never fires onend
  });
}
function stopSpeaking() {
  if (synth) synth.cancel();
}

let actx = null;
let master = null;
function ctx() {
  if (!actx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    actx = new AC();
    master = actx.createGain();
    master.gain.value = 0.18;
    // Band-pass filter makes everything sound like it's coming through a phone.
    const bp = actx.createBiquadFilter();
    bp.type = "bandpass";
    bp.frequency.value = 1400;
    bp.Q.value = 0.6;
    master.connect(bp).connect(actx.destination);
  }
  if (actx.state === "suspended") actx.resume();
  return actx;
}
function tone(freqs, start, dur, vol = 1, type = "sine") {
  const c = ctx();
  if (!c) return;
  const g = c.createGain();
  g.gain.setValueAtTime(0, start);
  g.gain.linearRampToValueAtTime(vol, start + 0.02);
  g.gain.setValueAtTime(vol, start + dur - 0.03);
  g.gain.linearRampToValueAtTime(0, start + dur);
  g.connect(master);
  for (const f of freqs) {
    const o = c.createOscillator();
    o.type = type;
    o.frequency.value = f;
    o.connect(g);
    o.start(start);
    o.stop(start + dur + 0.05);
  }
}
const sfx = {
  async ringback(times = 2) {
    recLog("sfx", { name: "ringback", times });
    const c = soundOn && !REC ? ctx() : null;
    for (let i = 0; i < times; i++) {
      if (c) tone([440, 480], c.currentTime, 1.5, 0.5);
      await sleep(2300);
    }
  },
  async dtmf(key) {
    recLog("sfx", { name: "dtmf", key });
    const map = { 1: [697, 1209], 2: [697, 1336], 3: [697, 1477], 4: [770, 1209], 5: [770, 1336], 6: [770, 1477], 7: [852, 1209], 8: [852, 1336], 9: [852, 1477], 0: [941, 1336] };
    const c = soundOn && !REC ? ctx() : null;
    if (c) tone(map[key] || map[1], c.currentTime, 0.22, 0.6);
    await sleep(500);
  },
  holdMusic(seconds) {
    recLog("sfx", { name: "hold", seconds });
    const c = soundOn && !REC ? ctx() : null;
    if (!c) return;
    const notes = [523.25, 659.25, 783.99, 659.25, 587.33, 698.46, 880, 698.46, 523.25, 659.25, 783.99, 1046.5, 987.77, 783.99, 659.25, 587.33];
    const step = 0.28;
    const n = Math.floor(seconds / step);
    for (let i = 0; i < n; i++) tone([notes[i % notes.length], notes[i % notes.length] / 2], c.currentTime + i * step, step * 0.9, 0.28, "triangle");
  },
  async hangup() {
    recLog("sfx", { name: "hangup" });
    const c = soundOn && !REC ? ctx() : null;
    if (c) for (let i = 0; i < 3; i++) tone([480, 620], c.currentTime + i * 0.3, 0.18, 0.5);
    await sleep(900);
  },
};

// ======================================================================
// Speech recognition (mic)
// ======================================================================
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
function attachMic(btn, input, onDone) {
  if (!SR) {
    btn.classList.add("hidden");
    return;
  }
  let rec = null;
  btn.addEventListener("click", () => {
    if (rec) {
      rec.stop();
      return;
    }
    stopSpeaking();
    rec = new SR();
    rec.lang = "en-US";
    rec.interimResults = true;
    rec.continuous = false;
    const before = input.value.trim();
    let finalText = "";
    rec.onresult = (e) => {
      let interim = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        if (e.results[i].isFinal) finalText += e.results[i][0].transcript;
        else interim += e.results[i][0].transcript;
      }
      input.value = [before, finalText, interim].filter(Boolean).join(" ").trim();
    };
    rec.onerror = (e) => {
      if (e.error === "not-allowed") toast("Microphone access was blocked. You can type instead.");
    };
    rec.onend = () => {
      btn.classList.remove("listening");
      rec = null;
      if (finalText && onDone) onDone(input.value.trim());
    };
    btn.classList.add("listening");
    try {
      rec.start();
    } catch {
      btn.classList.remove("listening");
      rec = null;
    }
  });
}

// ======================================================================
// API (live server, or the scripted sample call)
// ======================================================================
async function api(op, payload) {
  if (S.mode === "sample") {
    await sleep(op === "plan" ? 1400 : 650);
    if (op === "plan") return structuredClone(SAMPLE.plan);
    if (op === "setup") return structuredClone(SAMPLE.world);
    if (op === "agent") return structuredClone(SAMPLE.agentTurns[Math.min(agentIndex(payload.transcript), SAMPLE.agentTurns.length - 1)]);
    if (op === "business") return structuredClone(SAMPLE.businessTurns[Math.min(businessIndex(payload.transcript), SAMPLE.businessTurns.length - 1)]);
  }
  let res;
  try {
    res = await fetch("api/agent", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ op, payload }),
    });
  } catch {
    throw new Error("Couldn't reach the server. Check your connection.");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Something went wrong.");
  return data;
}

// ======================================================================
// UI helpers
// ======================================================================
function show(stage) {
  document.querySelectorAll(".stage").forEach((s) => s.classList.toggle("active", s.id === `stage-${stage}`));
  window.scrollTo({ top: 0, behavior: "smooth" });
  recLog("stage", { stage });
}

let toastTimer = null;
function toast(msg, withSample = false) {
  $("toastText").textContent = msg;
  $("toastSample").classList.toggle("hidden", !withSample);
  $("toast").classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $("toast").classList.add("hidden"), 9000);
}

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

function fmtTime(sec) {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

async function typeInto(input, text, cps = 38) {
  input.value = "";
  for (const ch of text) {
    input.value += ch;
    await sleep(1000 / cps);
  }
}

// ======================================================================
// Transcript
// ======================================================================
const LABEL = () => ({
  agent: "Ringback (AI)",
  business: S.world?.receptionist_name ? `${S.world.receptionist_name} · ${S.world.business_name}` : "Business",
  ivr: "Automated menu",
  user: "You → Ringback (business can't hear this)",
});

function addLine(speaker, text, kind = "") {
  S.transcript.push({ speaker, kind, text });
  const box = $("transcript");
  removeTyping();
  if (speaker === "event") {
    box.appendChild(el("div", "event", text));
  } else {
    const line = el("div", `line ${speaker}`);
    line.appendChild(el("div", "who", LABEL()[speaker]));
    line.appendChild(el("div", "bubble", text));
    box.appendChild(line);
  }
  box.scrollTop = box.scrollHeight;
}
function showTyping(side) {
  removeTyping();
  const t = el("div", `typing ${side === "agent" ? "agent-side" : ""}`);
  t.id = "typing";
  t.innerHTML = '<span class="dots"><i></i><i></i><i></i></span>';
  $("transcript").appendChild(t);
  $("transcript").scrollTop = $("transcript").scrollHeight;
}
function removeTyping() {
  $("typing")?.remove();
}

function setStatus(text) {
  $("callStatus").textContent = text;
}
function talking(who) {
  const a = $("avatar");
  const bars = $("bars");
  a.classList.remove("biz-talking", "agent-talking", "ringing");
  bars.className = "bars";
  if (who === "agent") {
    a.classList.add("agent-talking");
    bars.className = "bars on agent";
  } else if (who === "business" || who === "ivr") {
    a.classList.add("biz-talking");
    bars.className = "bars on biz";
  } else if (who === "ringing") {
    a.classList.add("ringing");
  }
}

async function say(speaker, text) {
  if (!text) return;
  addLine(speaker, text);
  talking(speaker);
  setStatus(speaker === "agent" ? "Ringback is speaking" : speaker === "ivr" ? "Automated menu" : `${S.world?.receptionist_name || "Business"} is speaking`);
  await speak(text, speaker);
  talking(null);
}

// ======================================================================
// Flow: plan
// ======================================================================
async function startPlan() {
  const text = $("requestInput").value.trim();
  if (!text) {
    $("requestInput").focus();
    toast("Tell me what to call about first, or tap one of the examples.");
    return;
  }
  ctx(); // unlock audio on this click
  S.request = text;
  S.answers = [];
  await runPlan();
}

async function runPlan() {
  const run = S.runId;
  show("plan");
  $("requestEcho").textContent = `“${S.request}”`;
  $("planLoading").classList.remove("hidden");
  $("planBody").classList.add("hidden");
  $("planQuestion").classList.add("hidden");
  $("planTitle").textContent = "Planning the call";
  try {
    const plan = await api("plan", { request: S.request, answers: S.answers });
    if (run !== S.runId) return;
    $("planLoading").classList.add("hidden");
    if (!plan.ready) {
      $("planTitle").textContent = "One quick question";
      $("planQuestionText").textContent = plan.question || "Could you add a bit more detail?";
      $("planQuestion").classList.remove("hidden");
      $("planAnswer").value = "";
      $("planAnswer").focus();
      speak(plan.question, "agent");
      return;
    }
    S.plan = plan;
    renderPlan(plan);
    S.worldPromise = api("setup", { brief: plan.brief }); // build the simulated business in the background
    S.worldPromise.catch(() => {});
    if (S.mode === "sample") {
      await sleep(3200);
      if (run === S.runId) startCall();
    }
  } catch (e) {
    if (run !== S.runId) return;
    show("home");
    toast(e.message, true);
  }
}

function renderPlan(plan) {
  $("planTitle").textContent = "Here's my plan";
  $("planSummary").textContent = plan.summary_for_user;
  const b = plan.brief || {};
  const grid = $("briefGrid");
  grid.innerHTML = "";
  const item = (title, val, wide) => {
    if (!val || (Array.isArray(val) && !val.length)) return;
    const d = el("div", `brief-item${wide ? " wide" : ""}`);
    d.appendChild(el("h4", null, title));
    if (Array.isArray(val)) {
      const ul = el("ul");
      val.forEach((v) => ul.appendChild(el("li", null, v)));
      d.appendChild(ul);
    } else d.appendChild(el("p", null, val));
    grid.appendChild(d);
  };
  item("Calling", [b.business_name, b.business_type].filter(Boolean).join(" · "));
  item("Goal", b.goal);
  item("Must have", b.must_have);
  item("Already approved", b.flexible);
  item("Allowed to share", b.share_ok);
  item("Will check with you if", b.check_with_user_if);
  $("planBody").classList.remove("hidden");
}

function answerPlanQuestion() {
  const a = $("planAnswer").value.trim();
  if (!a) return;
  S.answers.push({ q: $("planQuestionText").textContent, a });
  runPlan();
}

// ======================================================================
// Flow: the call
// ======================================================================
let timerInt = null;
function startTimer() {
  S.startedAt = Date.now();
  clearInterval(timerInt);
  timerInt = setInterval(() => ($("callTimer").textContent = fmtTime((Date.now() - S.startedAt) / 1000)), 500);
}

async function startCall() {
  const run = S.runId;
  ctx();
  S.transcript = [];
  S.trace = [];
  S.decisions = 0;
  S.agentTurns = 0;
  S.ended = false;
  $("transcript").innerHTML = "";
  $("askCard").classList.add("hidden");
  $("holdFF").classList.add("hidden");
  const name = S.plan?.brief?.business_name || "Business";
  $("bizName").textContent = name;
  $("avatarInitial").textContent = name.trim()[0]?.toUpperCase() || "B";
  $("callLabel").textContent = S.mode === "sample" ? "Sample call" : "Live call";
  $("callTimer").textContent = "00:00";
  show("call");

  try {
    setStatus("Dialing…");
    talking("ringing");
    addLine("event", `Calling ${name}`);
    startTimer();
    await sfx.ringback(2);
    S.world = await S.worldPromise;
    if (run !== S.runId) return;
    $("bizName").textContent = S.world.business_name || name;

    // Automated menu
    const ivr = S.world.ivr || {};
    const menu = [ivr.greeting, ...(ivr.options || []).map((o) => `For ${o.label}, press ${o.key}.`)].filter(Boolean).join(" ");
    if (menu) await say("ivr", menu);

    let needBusiness = !menu; // with no menu, the receptionist answers first
    let guard = 0;
    while (!S.ended && run === S.runId && guard++ < 24) {
      if (needBusiness) {
        const biz = await businessStep();
        if (run !== S.runId) return;
        if (biz.end_call) {
          const last = await agentStep(true);
          if (run !== S.runId) return;
          await finishCall(last);
          return;
        }
      }
      const r = await agentStep(false);
      if (run !== S.runId) return;

      if (r.action === "press_key") {
        const opt = (ivr.options || []).find((o) => o.key === r.key);
        addLine("event", `Pressed ${r.key}${opt ? ` · ${opt.label}` : ""}`, "press");
        await sfx.dtmf(r.key);
        await holdSequence();
        needBusiness = true;
      } else if (r.action === "ask_user") {
        await say("agent", r.say);
        const answer = await askUser(r);
        if (run !== S.runId) return;
        addLine("user", answer);
        S.decisions++;
        needBusiness = false; // agent resumes the call right away
      } else if (r.action === "end_call") {
        await finishCall(r);
        return;
      } else {
        await say("agent", r.say);
        needBusiness = true;
      }
    }
    if (!S.ended && run === S.runId) {
      await finishCall({ action: "end_call", say: "", outcome: { status: "partial", headline: "The call ran long", details: [], sms: "The call ran long, so I wrapped it up." } });
    }
  } catch (e) {
    if (run !== S.runId) return;
    stopSpeaking();
    clearInterval(timerInt);
    show("home");
    toast(e.message, true);
  }
}

async function agentStep(final) {
  showTyping("agent");
  setStatus("Ringback is thinking");
  const r = await api("agent", { brief: S.plan.brief, transcript: S.transcript, final });
  removeTyping();
  S.agentTurns++;
  S.trace.push(r);
  return r;
}

async function businessStep() {
  showTyping("business");
  setStatus(`${S.world?.receptionist_name || "Business"} is talking`);
  const r = await api("business", { world: S.world, transcript: S.transcript });
  removeTyping();
  await say("business", r.say);
  return r;
}

async function holdSequence() {
  const mins = S.world?.simulated_hold_minutes || 8;
  setStatus("On hold");
  talking(null);
  $("holdFF").classList.remove("hidden");
  const total = mins * 60;
  const dur = 4200;
  sfx.holdMusic(dur / 1000);
  const t0 = performance.now();
  await new Promise((resolve) => {
    const tick = () => {
      const p = Math.min(1, (performance.now() - t0) / dur);
      $("holdFill").style.width = `${p * 100}%`;
      $("holdClock").textContent = fmtTime(p * total).replace(/^0/, "");
      if (p < 1) requestAnimationFrame(tick);
      else resolve();
    };
    requestAnimationFrame(tick);
  });
  $("holdFF").classList.add("hidden");
  addLine("event", `On hold ${mins} min · Ringback waited so you didn't have to (sped up for the demo)`);
}

function askUser(r) {
  return new Promise((resolve) => {
    setStatus("Business on hold · waiting for you");
    talking(null);
    const card = $("askCard");
    $("askQ").textContent = r.question_for_user || "How should I respond?";
    const opts = $("askOptions");
    opts.innerHTML = "";
    $("askInput").value = "";
    const done = (val) => {
      card.classList.add("hidden");
      cleanup();
      resolve(val);
    };
    (r.options || []).forEach((o) => {
      const b = el("button", null, o);
      b.addEventListener("click", () => done(o));
      opts.appendChild(b);
    });
    const send = () => {
      const v = $("askInput").value.trim();
      if (v) done(v);
    };
    const onKey = (e) => e.key === "Enter" && send();
    $("askSend").addEventListener("click", send);
    $("askInput").addEventListener("keydown", onKey);
    function cleanup() {
      $("askSend").removeEventListener("click", send);
      $("askInput").removeEventListener("keydown", onKey);
    }
    card.classList.remove("hidden");
    card.scrollIntoView({ behavior: "smooth", block: "nearest" });
    speak(r.question_for_user, "agent");

    if (S.mode === "sample") {
      // Hands-free sample: "you" tap the scripted choice after a moment.
      setTimeout(() => {
        const btn = [...opts.children].find((b) => b.textContent === SAMPLE.userChoice) || opts.children[0];
        if (!btn) return;
        btn.classList.add("picked");
        setTimeout(() => btn.click(), 700);
      }, REC ? (REC.durations[r.question_for_user] || 4000) + 1400 : 4600);
    }
  });
}

async function finishCall(r) {
  if (S.ended) return;
  S.ended = true;
  if (r.say) await say("agent", r.say);
  setStatus("Call ended");
  talking(null);
  await sfx.hangup();
  clearInterval(timerInt);
  addLine("event", "Call ended");
  await sleep(900);
  showResult(r.outcome || { status: "partial", headline: "Call ended", details: [], sms: "" });
}

// ======================================================================
// Result
// ======================================================================
function showResult(o) {
  const callSec = (Date.now() - S.startedAt) / 1000;
  $("resultHeadline").textContent = o.headline || "Call complete";
  const pill = $("statusPill");
  pill.className = `status-pill ${o.status}`;
  pill.textContent = o.status === "success" ? "Success" : o.status === "failed" ? "Didn't work out" : "Partly done";

  const dl = $("resultDetails");
  dl.innerHTML = "";
  (o.details || []).forEach((d) => {
    dl.appendChild(el("dt", null, d.label));
    dl.appendChild(el("dd", null, d.value));
  });

  const hold = S.world?.simulated_hold_minutes || 0;
  const stats = $("resultStats");
  stats.innerHTML = "";
  [
    [`~${hold + Math.max(1, Math.round(callSec / 60))} min`, "of your time saved"],
    [`${hold} min`, "on hold, handled for you"],
    [String(S.decisions), S.decisions === 1 ? "decision sent to you" : "decisions sent to you"],
    [String(S.agentTurns), "agent decisions on the call"],
  ].forEach(([b, s]) => {
    const d = el("div", "stat");
    d.appendChild(el("b", null, b));
    d.appendChild(el("span", null, s));
    stats.appendChild(d);
  });

  $("smsText").textContent = o.sms || o.headline || "Call finished.";

  const ol = $("traceList");
  ol.innerHTML = "";
  S.trace.forEach((t) => {
    const li = el("li");
    li.appendChild(el("code", null, t.action + (t.key ? ` ${t.key}` : "")));
    li.appendChild(document.createTextNode(" " + (t.reason || t.say || "")));
    ol.appendChild(li);
  });
  $("briefJson").textContent = "Call brief:\n" + JSON.stringify(S.plan?.brief || {}, null, 2);
  show("result");
}

// ======================================================================
// Reset, sample mode, wiring
// ======================================================================
function reset(mode = "live") {
  S.runId++;
  S.mode = mode;
  S.ended = true;
  stopSpeaking();
  clearInterval(timerInt);
  $("askCard").classList.add("hidden");
}

async function playSample() {
  reset("sample");
  const run = S.runId;
  ctx();
  show("home");
  window.scrollTo({ top: 0 });
  await sleep(500);
  await typeInto($("requestInput"), SAMPLE.request);
  if (run !== S.runId) return;
  await sleep(600);
  S.request = SAMPLE.request;
  S.answers = [];
  runPlan();
}

function hangUp() {
  if (S.ended) return;
  const run = S.runId;
  reset(S.mode);
  S.runId = run + 1;
  sfx.hangup();
  addLine("event", "You ended the call");
  showResult({ status: "partial", headline: "You ended the call", details: [], sms: "Call ended early. Want me to try again later?" });
}

function init() {
  attachMic($("micBtn"), $("requestInput"));
  attachMic($("planMic"), $("planAnswer"), answerPlanQuestion);
  attachMic($("askMic"), $("askInput"), () => $("askSend").click());

  document.querySelectorAll(".chip").forEach((c) =>
    c.addEventListener("click", () => {
      $("requestInput").value = c.dataset.text;
      $("requestInput").focus();
    })
  );
  $("planBtn").addEventListener("click", () => {
    reset("live");
    startPlan();
  });
  $("requestInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      $("planBtn").click();
    }
  });
  $("sampleBtn").addEventListener("click", playSample);
  $("sampleAgainBtn").addEventListener("click", playSample);
  $("toastSample").addEventListener("click", () => {
    $("toast").classList.add("hidden");
    playSample();
  });
  $("toastClose").addEventListener("click", () => $("toast").classList.add("hidden"));
  $("backFromPlan").addEventListener("click", () => {
    reset("live");
    show("home");
  });
  $("planAnswerBtn").addEventListener("click", answerPlanQuestion);
  $("planAnswer").addEventListener("keydown", (e) => e.key === "Enter" && answerPlanQuestion());
  $("callBtn").addEventListener("click", () => startCall());
  $("hangupBtn").addEventListener("click", hangUp);
  $("againBtn").addEventListener("click", () => {
    reset("live");
    $("requestInput").value = "";
    show("home");
    $("requestInput").focus();
  });
  $("soundToggle").addEventListener("click", () => {
    soundOn = !soundOn;
    $("soundToggle").setAttribute("aria-pressed", String(soundOn));
    $("soundToggle").title = soundOn ? "Voice on" : "Voice off";
    if (!soundOn) stopSpeaking();
  });
  if (params.get("github")) $("githubLink").href = params.get("github");
  if (params.has("sample")) setTimeout(playSample, 400);
}

init();
