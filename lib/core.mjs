// Ringback server core: prompts, model calls, validation and rate limits.
// Shared by the Vercel function (api/agent.js), the Netlify function
// (netlify/functions/agent.mjs) and the local dev server (dev-server.mjs).

import { SAMPLE, agentIndex, businessIndex } from "../public/sample-call.js";

const MAX_TRANSCRIPT = 40;
const MAX_STR = 600;
const MAX_AGENT_TURNS = 14;

// ---------- small helpers ----------

const clip = (s, n = MAX_STR) => String(s ?? "").slice(0, n);

function cleanTranscript(t) {
  if (!Array.isArray(t)) return [];
  return t.slice(-MAX_TRANSCRIPT).map((e) => ({
    speaker: clip(e?.speaker, 20),
    kind: clip(e?.kind, 20),
    text: clip(e?.text),
  }));
}

function cleanObj(o, depth = 0) {
  // Keeps only plain JSON data with bounded sizes.
  if (depth > 4) return null;
  if (typeof o === "string") return clip(o);
  if (typeof o === "number" || typeof o === "boolean") return o;
  if (Array.isArray(o)) return o.slice(0, 12).map((x) => cleanObj(x, depth + 1));
  if (o && typeof o === "object") {
    const out = {};
    for (const k of Object.keys(o).slice(0, 20)) out[clip(k, 40)] = cleanObj(o[k], depth + 1);
    return out;
  }
  return null;
}

const AGENT_VIEW = { agent: "RINGBACK (you)", business: "BUSINESS", ivr: "AUTOMATED MENU", user: "CLIENT (private, not heard by business)" };
const BUSINESS_VIEW = { agent: "CALLER", business: "YOU" };

function transcriptText(t, name = AGENT_VIEW) {
  return t
    .map((e) => (e.speaker === "event" ? `[${e.text}]` : `${name[e.speaker] || e.speaker}: ${e.text}`))
    .join("\n");
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {}
  const m = String(text).match(/\{[\s\S]*\}/);
  if (m) {
    try {
      return JSON.parse(m[0]);
    } catch {}
  }
  throw new Error("Model did not return valid JSON");
}

function today() {
  return new Date().toLocaleDateString("en-US", { weekday: "long", year: "numeric", month: "long", day: "numeric" });
}

// ---------- prompts ----------

const PLAN_SYSTEM = `You are the planning step of Ringback, an AI that makes phone calls to businesses on a client's behalf.
Today is {TODAY}.
Turn the client's request into a call brief. Only use facts the client gave you. Never invent the client's personal details.
If something critical is missing that the business will certainly need (for example a name for a booking, or which day), set ready=false and ask ONE short question. Otherwise ready=true.
If the client named no business, choose a plausible generic local one that fits (e.g. "Corner Pharmacy").
If the request is not something a phone call to a business can do, or is harmful, deceptive or harassing, set ready=false and use "question" to explain briefly what Ringback can do instead.
Return ONLY JSON:
{"ready": boolean,
 "question": string,
 "summary_for_user": string (1-2 sentences, first person, what you will do and when you will check back),
 "brief": {"business_name": string, "business_type": string, "goal": string,
   "must_have": string[], "flexible": string[] (alternatives the client already approved),
   "client_name": string, "share_ok": string[] (exact facts you may share),
   "check_with_user_if": string[] (situations needing the client's decision)}}`;

const SETUP_SYSTEM = `You design a realistic simulated business for a phone call demo. A separate AI will play the receptionist using your design.
Make it believable and specific. Include exactly ONE complication that forces the caller to check a decision with their client (e.g. requested time is full but alternatives exist, refill needs doctor approval, a fee applies). The complication must be solvable.
Return ONLY JSON:
{"business_name": string (use the one in the brief),
 "receptionist_name": string,
 "ivr": {"greeting": string (one sentence), "options": [{"key": "1"|"2"|"3"|"4", "label": string (short noun phrase, e.g. "reservations", "pharmacy", "billing")}] (3 or 4 options, one clearly right for the goal)},
 "simulated_hold_minutes": integer 3-15,
 "facts": string[] (3-6 concrete facts the receptionist knows),
 "twist": string,
 "personality": string}`;

const BUSINESS_SYSTEM = `You are {RECEPTIONIST}, answering the phone at {BUSINESS}. You just picked up after the caller was on hold.
Your personality: {PERSONALITY}
Facts you know: {FACTS}
Complication to introduce naturally when relevant: {TWIST}
Rules: always speak English (a single foreign word for flavor is fine). Speak like a real person on the phone, 1-2 short sentences (max 35 words). Stay consistent with the facts. Ask for details a real business would need. Do not solve the complication for the caller. If you give a confirmation, invent a short code. When the caller says goodbye, say a brief goodbye and set end_call=true.
Return ONLY JSON: {"say": string, "end_call": boolean}`;

const AGENT_SYSTEM = `You are Ringback, an AI assistant on a live phone call with a business, calling on behalf of your client.
Call brief (the ONLY facts you know about the client):
{BRIEF}
Rules:
- In your first sentence to a human, say you are an AI assistant calling on behalf of the client.
- Talk like a polite, efficient person on the phone, in English: 1-2 short sentences, max 35 words. No lists, no emojis.
- Never invent or guess client details. Only share facts listed in share_ok. If asked for anything else, politely decline or say you'll pass it on.
- If the business offers something outside must_have/flexible, or anything in check_with_user_if comes up, or any cost or commitment appears: use action "ask_user". Your "say" asks the business to hold briefly; "question_for_user" explains the situation plainly to the client; "options" gives 2-4 short tappable answers.
- After the client answers (CLIENT lines), resume the call: thank the business for holding and act on the answer.
- If you hear an automated menu, use action "press_key" with the right key and an empty "say".
- When the goal is done (or clearly impossible), read the key details back, thank them, and use action "end_call" with an outcome.
Return ONLY JSON:
{"action": "continue"|"ask_user"|"press_key"|"end_call",
 "say": string,
 "key": string (only for press_key),
 "reason": string (one short sentence on why, shown in the agent trace),
 "question_for_user": string (only for ask_user),
 "options": string[] (only for ask_user),
 "outcome": {"status": "success"|"partial"|"failed", "headline": string, "details": [{"label": string, "value": string}], "sms": string (the text message summary sent to the client)} (only for end_call)}`;

// ---------- model provider ----------

const GEMINI_MODELS = () =>
  [process.env.GEMINI_MODEL, "gemini-3.5-flash-lite", "gemini-flash-latest", "gemini-3.1-flash-lite"].filter(Boolean);

let workingModel = null;

async function geminiCall(model, system, user, temperature, withThinking) {
  const generationConfig = { responseMimeType: "application/json", temperature, maxOutputTokens: 2048 };
  if (withThinking) generationConfig.thinkingConfig = { thinkingLevel: "low" };
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: "user", parts: [{ text: user }] }],
      generationConfig,
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(body?.error?.message || `Gemini error ${res.status}`);
    err.status = res.status;
    throw err;
  }
  const parts = body?.candidates?.[0]?.content?.parts || [];
  const text = parts.filter((p) => !p.thought).map((p) => p.text || "").join("");
  if (!text) throw new Error("Empty model response");
  return text;
}

async function callModel(system, user, temperature = 0.6) {
  if (!process.env.GEMINI_API_KEY) {
    const e = new Error("Server is missing GEMINI_API_KEY");
    e.status = 503;
    throw e;
  }
  const models = workingModel ? [workingModel, ...GEMINI_MODELS().filter((m) => m !== workingModel)] : GEMINI_MODELS();
  let lastErr;
  for (const model of models) {
    for (const withThinking of [true, false]) {
      try {
        const text = await geminiCall(model, system, user, temperature, withThinking);
        workingModel = model;
        return parseJson(text);
      } catch (e) {
        lastErr = e;
        if (e.status === 429) throw e; // rate limited: stop, tell the page
        if (e.status === 400 && withThinking) continue; // retry without thinking config
        break; // 404 or other: try the next model
      }
    }
  }
  throw lastErr;
}

// ---------- operations ----------

async function opPlan({ request, answers }) {
  const req = clip(request, 500);
  if (!req.trim()) throw Object.assign(new Error("Empty request"), { status: 400 });
  const qa = (Array.isArray(answers) ? answers.slice(0, 3) : [])
    .map((a) => `Q: ${clip(a?.q, 300)}\nA: ${clip(a?.a, 300)}`)
    .join("\n");
  const out = await callModel(
    PLAN_SYSTEM.replace("{TODAY}", today()),
    `Client request: ${req}${qa ? `\nFollow-up answers:\n${qa}` : ""}`,
    0.3
  );
  return {
    ready: !!out.ready,
    question: clip(out.question, 300),
    summary_for_user: clip(out.summary_for_user, 400),
    brief: cleanObj(out.brief || {}),
  };
}

async function opSetup({ brief, curveball }) {
  const forced = curveball ? `\nUse THIS as the complication and personality, exactly: ${clip(curveball, 500)}` : "";
  const out = await callModel(SETUP_SYSTEM, `Call brief:\n${JSON.stringify(cleanObj(brief))}${forced}`, 0.9);
  const opts = Array.isArray(out?.ivr?.options) ? out.ivr.options.slice(0, 4) : [];
  return {
    business_name: clip(out.business_name || brief?.business_name, 80),
    receptionist_name: clip(out.receptionist_name || "Sam", 40),
    ivr: {
      greeting: clip(out?.ivr?.greeting, 200),
      options: opts.map((o, i) => ({ key: clip(o?.key || String(i + 1), 2), label: clip(o?.label, 60) })),
    },
    simulated_hold_minutes: Math.max(3, Math.min(15, parseInt(out.simulated_hold_minutes, 10) || 8)),
    facts: (Array.isArray(out.facts) ? out.facts : []).slice(0, 6).map((f) => clip(f, 200)),
    twist: clip(out.twist, 300),
    personality: clip(out.personality, 150),
  };
}

async function opBusiness({ world, transcript }) {
  const w = cleanObj(world) || {};
  const t = cleanTranscript(transcript).filter((e) => e.speaker === "agent" || e.speaker === "business");
  const system = BUSINESS_SYSTEM.replace("{RECEPTIONIST}", w.receptionist_name || "the receptionist")
    .replace("{BUSINESS}", w.business_name || "the business")
    .replace("{PERSONALITY}", w.personality || "friendly")
    .replace("{FACTS}", (w.facts || []).join("; "))
    .replace("{TWIST}", w.twist || "none");
  const out = await callModel(
    system,
    `Call so far (CALLER is an AI assistant):\n${transcriptText(t, BUSINESS_VIEW) || "(you are picking up now)"}\n\nYour next line:`,
    0.8
  );
  return { say: clip(out.say, 400), end_call: !!out.end_call };
}

async function opAgent({ brief, transcript, final }) {
  const t = cleanTranscript(transcript);
  if (t.filter((e) => e.speaker === "agent").length >= MAX_AGENT_TURNS) {
    return {
      action: "end_call",
      say: "Thanks for your help today, I'll follow up later. Goodbye!",
      reason: "Turn limit reached.",
      outcome: { status: "partial", headline: "Call ended at the turn limit", details: [], sms: "The call ran long, so I wrapped it up. Want me to try again?" },
    };
  }
  const out = await callModel(
    AGENT_SYSTEM.replace("{BRIEF}", JSON.stringify(cleanObj(brief))),
    `Call so far:\n${transcriptText(t)}\n\n${final ? "The business is hanging up. Wrap up now with action end_call and an outcome." : "Your next move:"}`,
    0.4
  );
  const action = ["continue", "ask_user", "press_key", "end_call"].includes(out.action) ? out.action : "continue";
  const res = { action, say: clip(out.say, 400), reason: clip(out.reason, 200) };
  if (action === "press_key") res.key = clip(out.key, 2) || "1";
  if (action === "ask_user") {
    res.question_for_user = clip(out.question_for_user, 400);
    res.options = (Array.isArray(out.options) ? out.options : []).slice(0, 4).map((o) => clip(o, 60));
  }
  if (action === "end_call") {
    const o = out.outcome || {};
    res.outcome = {
      status: ["success", "partial", "failed"].includes(o.status) ? o.status : "partial",
      headline: clip(o.headline, 120),
      details: (Array.isArray(o.details) ? o.details : []).slice(0, 6).map((d) => ({ label: clip(d?.label, 40), value: clip(d?.value, 120) })),
      sms: clip(o.sms, 400),
    };
  }
  return res;
}

// ---------- natural voices (Gemini TTS) ----------

const TTS_MODELS = () => [process.env.TTS_MODEL, "gemini-3.1-flash-tts-preview", "gemini-2.5-flash-preview-tts"].filter(Boolean);
const VOICES = { agent: "Kore", business: "Puck", ivr: "Leda" };
let workingTts = null;

async function opTts({ text, who }) {
  const t = clip(text, 400).trim();
  if (!t) throw Object.assign(new Error("Empty text"), { status: 400 });
  if (!process.env.GEMINI_API_KEY) throw Object.assign(new Error("No key"), { status: 503 });
  const voiceName = VOICES[who] || VOICES.agent;
  const models = workingTts ? [workingTts, ...TTS_MODELS().filter((m) => m !== workingTts)] : TTS_MODELS();
  let lastErr;
  for (const model of models) {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: t }] }],
        generationConfig: { responseModalities: ["AUDIO"], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName } } } },
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      lastErr = Object.assign(new Error(body?.error?.message || `TTS error ${res.status}`), { status: res.status });
      continue; // each model has its own quota, so try the next one
    }
    const part = (body?.candidates?.[0]?.content?.parts || []).find((p) => p.inlineData?.data);
    if (!part) {
      lastErr = new Error("No audio in TTS response");
      continue;
    }
    workingTts = model;
    const rate = parseInt((part.inlineData.mimeType || "").match(/rate=(\d+)/)?.[1] || "24000", 10);
    return { audio: part.inlineData.data, rate, model };
  }
  throw lastErr || new Error("TTS failed");
}

// ---------- live voice mode (Gemini Live, ephemeral token) ----------

const LIVE_MODELS = () =>
  [process.env.LIVE_MODEL, "gemini-3.1-flash-live-preview", "gemini-2.5-flash-native-audio-preview-12-2025", "gemini-3.8-live"].filter(Boolean);

export function liveSystemPrompt(brief) {
  return `You are Ringback, an AI assistant on a live phone call with a business, calling on behalf of your client. The person you are talking to works at the business.
Call brief (the ONLY facts you know about the client):
${JSON.stringify(cleanObj(brief))}
How to behave:
- Wait for the business to greet you. Your first reply MUST start with "Hi, I'm an AI assistant calling on behalf of" plus the client's name, then say what you need. Never skip saying you are an AI.
- Sound like a warm, efficient person on the phone. Keep every reply to one or two short sentences.
- Never invent or guess client details. Only share facts listed in share_ok. If asked for anything else, politely decline or offer to pass the request on.
- If the business offers something outside must_have/flexible, or anything in check_with_user_if comes up, or a cost or commitment appears: first say "Could you hold for one moment while I check?", then call the ask_client tool. When it returns, thank them for holding and act on the client's answer.
- When the goal is done or clearly impossible, read the key details back, thank them, say goodbye, and then call end_call with the outcome.
- If the person is rude or asks you to do something unsafe or deceptive, stay polite, decline, and end the call.`;
}

async function opLiveToken({ brief }) {
  if (!process.env.GEMINI_API_KEY) throw Object.assign(new Error("No key"), { status: 503 });
  const { GoogleGenAI } = await import("@google/genai");
  const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY, httpOptions: { apiVersion: "v1alpha" } });
  const now = Date.now();
  const token = await ai.authTokens.create({
    config: {
      uses: 4, // lets the page try a few model IDs
      expireTime: new Date(now + 12 * 60 * 1000).toISOString(),
      newSessionExpireTime: new Date(now + 2 * 60 * 1000).toISOString(),
      httpOptions: { apiVersion: "v1alpha" },
    },
  });
  return { token: token.name, models: LIVE_MODELS(), system: liveSystemPrompt(brief || {}), voice: VOICES.agent, maxMinutes: 5 };
}

export { opPlan, opSetup, opBusiness, opAgent, callModel, parseJson, cleanObj };

// ---------- mock (local testing only, MOCK_LLM=1) ----------

async function mock(op, payload) {
  await new Promise((r) => setTimeout(r, 300));
  if (op === "plan") return SAMPLE.plan;
  if (op === "setup") return SAMPLE.world;
  const t = payload.transcript || [];
  if (op === "agent") return SAMPLE.agentTurns[Math.min(agentIndex(t), SAMPLE.agentTurns.length - 1)];
  if (op === "business") return SAMPLE.businessTurns[Math.min(businessIndex(t), SAMPLE.businessTurns.length - 1)];
  if (op === "tts") throw Object.assign(new Error("Mock has no TTS"), { status: 503 });
  if (op === "live_token") return { mock: true, models: ["mock"], system: liveSystemPrompt(payload.brief || {}), voice: "Kore", maxMinutes: 5 };
  throw Object.assign(new Error("Unknown op"), { status: 400 });
}

// ---------- rate limiting (best effort, per server instance) ----------

const hits = new Map();
let day = new Date().toDateString();
let dayCount = 0;

function rateLimit(ip) {
  const now = Date.now();
  const windowMs = 10 * 60 * 1000;
  const perIp = parseInt(process.env.RATE_LIMIT_PER_10_MIN || "120", 10);
  const perDay = parseInt(process.env.DAILY_REQUEST_LIMIT || "3000", 10);
  if (new Date().toDateString() !== day) {
    day = new Date().toDateString();
    dayCount = 0;
  }
  if (++dayCount > perDay) return "daily";
  const list = (hits.get(ip) || []).filter((t) => now - t < windowMs);
  list.push(now);
  hits.set(ip, list);
  if (hits.size > 5000) hits.clear();
  return list.length > perIp ? "ip" : null;
}

const tokenHits = new Map();
function rateLimitTokens(ip) {
  const now = Date.now();
  const max = parseInt(process.env.LIVE_SESSIONS_PER_HOUR || "8", 10);
  const list = (tokenHits.get(ip) || []).filter((t) => now - t < 60 * 60 * 1000);
  list.push(now);
  tokenHits.set(ip, list);
  if (tokenHits.size > 5000) tokenHits.clear();
  return list.length > max ? "tokens" : null;
}

// ---------- entry point ----------

export async function handle(body, ip = "unknown") {
  const op = body?.op;
  const payload = body?.payload || {};
  if (JSON.stringify(payload).length > 30000) return { status: 413, json: { error: "Request too large" } };
  const limited = rateLimit(ip) || (op === "live_token" ? rateLimitTokens(ip) : null);
  if (limited) return { status: 429, json: { error: "The live demo is busy right now. Try the sample call!" } };
  try {
    let result;
    if (process.env.MOCK_LLM === "1") result = await mock(op, payload);
    else if (op === "plan") result = await opPlan(payload);
    else if (op === "setup") result = await opSetup(payload);
    else if (op === "business") result = await opBusiness(payload);
    else if (op === "agent") result = await opAgent(payload);
    else if (op === "tts") result = await opTts(payload);
    else if (op === "live_token") result = await opLiveToken(payload);
    else return { status: 400, json: { error: "Unknown op" } };
    return { status: 200, json: result };
  } catch (e) {
    const status = e.status === 429 ? 429 : e.status === 400 ? 400 : e.status === 503 ? 503 : 502;
    const msg =
      status === 429
        ? "The live demo hit its free usage limit. Try the sample call!"
        : status === 503
        ? "The live demo isn't configured yet. Try the sample call!"
        : "The AI service had a hiccup. Please try again.";
    console.error("[ringback]", op, e.message);
    return { status, json: { error: msg } };
  }
}
