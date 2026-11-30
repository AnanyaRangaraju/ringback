// Live voice mode: you play the business, Ringback talks to you in real time
// through the Gemini Live API (speech in, speech out, interruptible).
// The browser connects directly with a short-lived token from /api/agent.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const median = (a) => (a.length ? [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)] : 0);

const TOOLS = [
  {
    functionDeclarations: [
      {
        name: "ask_client",
        description:
          "Put the business on hold and ask your client to decide something you are not allowed to decide yourself. Say a short hold line to the business before calling this.",
        parameters: {
          type: "OBJECT",
          properties: {
            question: { type: "STRING", description: "Plain explanation of the situation and the decision needed." },
            options: { type: "ARRAY", items: { type: "STRING" }, description: "2 to 4 short answer choices." },
          },
          required: ["question"],
        },
      },
      {
        name: "end_call",
        description: "Call this right after you have said goodbye, to hang up and report the outcome to your client.",
        parameters: {
          type: "OBJECT",
          properties: {
            status: { type: "STRING", enum: ["success", "partial", "failed"] },
            headline: { type: "STRING", description: "Short result, e.g. 'Table for 4 booked at Luigi's'." },
            details: {
              type: "ARRAY",
              items: { type: "OBJECT", properties: { label: { type: "STRING" }, value: { type: "STRING" } } },
            },
            sms: { type: "STRING", description: "Text message summary for the client." },
          },
          required: ["status", "headline", "sms"],
        },
      },
    ],
  },
];

// ---------------------------------------------------------------------------
// Microphone: 16 kHz, 16-bit PCM chunks from an AudioWorklet
// ---------------------------------------------------------------------------
const WORKLET = `
class Capture extends AudioWorkletProcessor {
  constructor() { super(); this.buf = []; this.ratio = sampleRate / 16000; this.pos = 0; }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    let sum = 0;
    for (let i = 0; i < ch.length; i++) sum += ch[i] * ch[i];
    // simple resample to 16 kHz
    for (; this.pos < ch.length; this.pos += this.ratio) {
      const s = Math.max(-1, Math.min(1, ch[Math.floor(this.pos)]));
      this.buf.push(s < 0 ? s * 0x8000 : s * 0x7fff);
    }
    this.pos -= ch.length;
    if (this.buf.length >= 640) {
      const out = new Int16Array(this.buf.splice(0, 640));
      this.port.postMessage({ pcm: out.buffer, rms: Math.sqrt(sum / ch.length) }, [out.buffer]);
    }
    return true;
  }
}
registerProcessor("rb-capture", Capture);`;

async function startMic(onChunk) {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
  });
  const ac = new AudioContext();
  const url = URL.createObjectURL(new Blob([WORKLET], { type: "application/javascript" }));
  await ac.audioWorklet.addModule(url);
  const src = ac.createMediaStreamSource(stream);
  const node = new AudioWorkletNode(ac, "rb-capture");
  node.port.onmessage = (e) => onChunk(e.data.pcm, e.data.rms);
  src.connect(node);
  return {
    stop() {
      stream.getTracks().forEach((t) => t.stop());
      ac.close();
    },
  };
}

function b64FromBuffer(buf) {
  const bytes = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

// ---------------------------------------------------------------------------
// Speaker: gapless playback of 24 kHz PCM chunks, stoppable on barge-in
// ---------------------------------------------------------------------------
function createPlayer(onState) {
  const ac = new AudioContext();
  let next = 0;
  const live = new Set();
  return {
    push(b64, rate = 24000) {
      if (ac.state === "suspended") ac.resume();
      const bin = atob(b64);
      const n = bin.length >> 1;
      const buf = ac.createBuffer(1, n, rate);
      const ch = buf.getChannelData(0);
      for (let i = 0; i < n; i++) {
        let v = bin.charCodeAt(2 * i) | (bin.charCodeAt(2 * i + 1) << 8);
        if (v >= 0x8000) v -= 0x10000;
        ch[i] = v / 32768;
      }
      const src = ac.createBufferSource();
      src.buffer = buf;
      src.connect(ac.destination);
      next = Math.max(next, ac.currentTime + 0.04);
      src.start(next);
      next += buf.duration;
      live.add(src);
      onState(true);
      src.onended = () => {
        live.delete(src);
        if (!live.size) onState(false);
      };
    },
    interrupt() {
      live.forEach((s) => {
        try {
          s.stop();
        } catch {}
      });
      live.clear();
      next = 0;
      onState(false);
    },
    get playing() {
      return live.size > 0;
    },
    async drain(maxMs = 15000) {
      const t0 = performance.now();
      while (live.size && performance.now() - t0 < maxMs) await sleep(100);
    },
    close() {
      this.interrupt();
      ac.close();
    },
  };
}

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------
export async function startLive(cfg, ui) {
  const { S, $, render, pushT, addEvent, setStatus, talking, askUser, sfx, startTimer } = ui;
  const latencies = [];
  let lastVoiceAt = 0; // last moment the business (you) was audibly speaking
  let typedAt = 0;
  let awaitingFirstAudio = false;
  let agentBubble = null;
  let agentText = "";
  let bizBubble = null;
  let bizText = "";
  let outcome = null;
  let finished = false;
  let micPaused = false;
  let mic = null;
  let session = null;

  const player = createPlayer((on) => {
    talking(on ? "agent" : null);
    setStatus(on ? "Ringback is speaking" : outcome ? "Wrapping up" : "Listening to you");
  });

  function closeBusinessLine() {
    if (bizText) pushT("business", bizText.trim());
    bizBubble = null;
    bizText = "";
  }
  function closeAgentLine() {
    if (agentText) pushT("agent", agentText.trim());
    agentBubble = null;
    agentText = "";
  }
  function appendBusiness(text) {
    if (!text) return;
    if (!bizBubble) bizBubble = render("business", "");
    bizText += text;
    bizBubble.querySelector(".bubble").textContent = bizText.trim();
  }
  function appendAgent(text) {
    if (!text) return;
    if (bizBubble) closeBusinessLine();
    if (!agentBubble) agentBubble = render("agent", "");
    agentText += text;
    agentBubble.querySelector(".bubble").textContent = agentText.trim();
  }
  function noteFirstAudio() {
    if (!awaitingFirstAudio) return;
    awaitingFirstAudio = false;
    const from = Math.max(lastVoiceAt, typedAt);
    if (!from) return;
    const ms = performance.now() - from;
    if (ms > 150 && ms < 10000) {
      latencies.push(ms);
      $("gapReadout").textContent = `Voice-to-voice ${(ms / 1000).toFixed(2)}s · median ${(median(latencies) / 1000).toFixed(2)}s`;
    }
  }

  async function finish(final) {
    if (finished) return;
    finished = true;
    await player.drain(6000);
    try {
      session?.close();
    } catch {}
    mic?.stop();
    player.close();
    closeAgentLine();
    closeBusinessLine();
    setStatus("Call ended");
    talking(null);
    await sfx.hangup();
    addEvent("Call ended");
    await sleep(700);
    const o = final || outcome || { status: "partial", headline: "Call ended", details: [], sms: "The call ended before we finished." };
    ui.onEnd(o, [
      [latencies.length ? `${(median(latencies) / 1000).toFixed(2)}s` : "n/a", "median voice-to-voice latency"],
      [latencies.length ? `${(Math.min(...latencies) / 1000).toFixed(2)}s` : "n/a", "fastest response"],
      [String(S.decisions), S.decisions === 1 ? "decision sent to you" : "decisions sent to you"],
      [String(S.transcript.filter((t) => t.speaker === "agent").length), "things Ringback said"],
    ]);
  }

  async function handleToolCall(fc) {
    const args = fc.args || {};
    if (fc.name === "ask_client") {
      await player.drain(8000);
      closeAgentLine();
      micPaused = true;
      S.trace.push({ action: "ask_user", reason: args.question });
      const answer = await askUser(
        { question_for_user: args.question, options: Array.isArray(args.options) ? args.options.slice(0, 4) : [] },
        { kicker: "📲 Now answer as the client · the business is on hold" }
      );
      if (finished) return;
      render("user", answer);
      pushT("user", answer);
      S.decisions++;
      micPaused = false;
      typedAt = performance.now();
      awaitingFirstAudio = true;
      session.sendToolResponse({ functionResponses: [{ id: fc.id, name: fc.name, response: { client_answer: answer } }] });
    } else if (fc.name === "end_call") {
      outcome = {
        status: ["success", "partial", "failed"].includes(args.status) ? args.status : "partial",
        headline: String(args.headline || "Call complete").slice(0, 120),
        details: (Array.isArray(args.details) ? args.details : []).slice(0, 6).map((d) => ({ label: String(d?.label || ""), value: String(d?.value || "") })),
        sms: String(args.sms || "").slice(0, 400),
      };
      S.trace.push({ action: "end_call", reason: outcome.headline });
      session.sendToolResponse({ functionResponses: [{ id: fc.id, name: fc.name, response: { result: "ok" } }] });
      await sleep(1200);
      finish(outcome);
    } else {
      session.sendToolResponse({ functionResponses: [{ id: fc.id, name: fc.name, response: { error: "unknown tool" } }] });
    }
  }

  function onMessage(m) {
    if (finished) return;
    const sc = m.serverContent;
    if (sc) {
      if (sc.interrupted) {
        player.interrupt();
        closeAgentLine();
      }
      if (sc.inputTranscription?.text) {
        if (agentBubble) closeAgentLine();
        appendBusiness(sc.inputTranscription.text);
        awaitingFirstAudio = true;
      }
      for (const part of sc.modelTurn?.parts || []) {
        if (part.inlineData?.data) {
          noteFirstAudio();
          const rate = parseInt((part.inlineData.mimeType || "").match(/rate=(\d+)/)?.[1] || "24000", 10);
          player.push(part.inlineData.data, rate);
        }
      }
      if (sc.outputTranscription?.text) appendAgent(sc.outputTranscription.text);
      if (sc.turnComplete) {
        closeAgentLine();
        awaitingFirstAudio = false;
      }
    }
    if (m.toolCall?.functionCalls) m.toolCall.functionCalls.forEach((fc) => handleToolCall(fc));
  }

  // ---- connect ----
  if (cfg.mock) {
    session = createMockSession(onMessage);
  } else {
    const { GoogleGenAI, Modality } = await import("./vendor/genai.mjs");
    const ai = new GoogleGenAI({ apiKey: cfg.token, httpOptions: { apiVersion: "v1alpha" } });
    let lastErr = null;
    for (const model of cfg.models) {
      try {
        session = await connectOnce(ai, Modality, model, cfg, onMessage, () => {
          if (!finished) {
            ui.toast("The live connection closed.");
            finish();
          }
        });
        break;
      } catch (e) {
        lastErr = e;
      }
    }
    if (!session) throw new Error(`Couldn't start live voice (${lastErr?.message || "no model available"}).`);
  }

  // ---- ready: you're the receptionist ----
  startTimer();
  S.startedAt = Date.now();
  addEvent(`You're the receptionist at ${S.plan.brief.business_name || "the business"}. Pick up by saying hello, e.g. "${S.plan.brief.business_name || "Hi"}, how can I help?"`);
  $("bizInputRow").classList.remove("hidden");

  // typed lines as the business
  const send = () => {
    const v = $("bizInput").value.trim();
    if (!v || finished) return;
    $("bizInput").value = "";
    if (agentBubble) closeAgentLine();
    player.interrupt();
    appendBusiness(v);
    closeBusinessLine();
    typedAt = performance.now();
    awaitingFirstAudio = true;
    session.sendRealtimeInput({ text: v });
  };
  const onKey = (e) => e.key === "Enter" && send();
  $("bizSend").onclick = send;
  $("bizInput").onkeydown = onKey;

  // Mic starts in the background, so typing works even while the browser asks for permission.
  setStatus(cfg.mock ? "Type below to talk (test mode)" : "Allow the microphone, or type below");
  if (!cfg.mock) {
    startMic((pcm, rms) => {
      if (finished || micPaused) return;
      if (rms > 0.02) lastVoiceAt = performance.now();
      session.sendRealtimeInput({ audio: { data: b64FromBuffer(pcm), mimeType: "audio/pcm;rate=16000" } });
    })
      .then((m) => {
        if (finished) return m.stop();
        mic = m;
        if (!player.playing) setStatus("Listening to you · say hello");
      })
      .catch(() => {
        setStatus("Mic not available · type below to talk");
        ui.toast("Microphone not available, so type your lines as the business instead.");
      });
  }

  const limit = setTimeout(() => finish({ status: "partial", headline: "Demo time limit reached", details: [], sms: "Live demo calls are capped at a few minutes." }), (cfg.maxMinutes || 5) * 60 * 1000);

  return {
    stop() {
      clearTimeout(limit);
      finished = true;
      try {
        session?.close();
      } catch {}
      mic?.stop();
      player.close();
      $("bizInputRow").classList.add("hidden");
    },
    hangUp() {
      clearTimeout(limit);
      finish({ status: "partial", headline: "You ended the call", details: [], sms: "Call ended early." });
    },
  };
}

function connectOnce(ai, Modality, model, cfg, onMessage, onUnexpectedClose) {
  return new Promise(async (resolve, reject) => {
    let ready = false;
    let session = null;
    const timer = setTimeout(() => !ready && reject(new Error(`${model}: setup timed out`)), 8000);
    try {
      session = await ai.live.connect({
        model,
        config: {
          responseModalities: [Modality.AUDIO],
          systemInstruction: cfg.system,
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: cfg.voice || "Kore" } } },
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          tools: TOOLS,
        },
        callbacks: {
          onmessage: (m) => {
            if (!ready && m.setupComplete) {
              ready = true;
              clearTimeout(timer);
              if (session) resolve(session);
              return;
            }
            onMessage(m);
          },
          onerror: (e) => !ready && reject(new Error(e?.message || `${model}: connection error`)),
          onclose: (e) => {
            if (!ready) {
              clearTimeout(timer);
              reject(new Error(e?.reason || `${model}: closed during setup`));
            } else onUnexpectedClose();
          },
        },
      });
      if (ready) resolve(session);
    } catch (e) {
      clearTimeout(timer);
      reject(e);
    }
  });
}

// ---------------------------------------------------------------------------
// Test double used only by the local mock server (MOCK_LLM=1)
// ---------------------------------------------------------------------------
function createMockSession(onMessage) {
  let turn = 0;
  const say = (text, tool) => {
    setTimeout(() => {
      onMessage({ serverContent: { outputTranscription: { text } } });
      if (tool) setTimeout(() => onMessage({ toolCall: { functionCalls: [tool] } }), 300);
      else onMessage({ serverContent: { turnComplete: true } });
    }, 400);
  };
  return {
    sendRealtimeInput({ text }) {
      if (!text) return;
      turn++;
      if (turn === 1) say("Hi! I'm an AI assistant calling on behalf of Ananya. I'd like a table for four this Friday at 7, please.");
      else if (turn === 2)
        say("Could you hold for one moment while I check?", {
          id: "t1",
          name: "ask_client",
          args: { question: "They can only do 8:45 on Friday. Is that OK?", options: ["8:45 works", "No, skip it"] },
        });
      else
        say("Perfect, thank you so much. Goodbye!", {
          id: "t2",
          name: "end_call",
          args: { status: "success", headline: "Table for 4 booked (test)", details: [{ label: "When", value: "Friday 8:45" }], sms: "Booked for Friday at 8:45." },
        });
    },
    sendToolResponse({ functionResponses }) {
      if (functionResponses[0].name === "ask_client") say("Thanks for holding! 8:45 works. It's under Ananya.");
    },
    close() {},
  };
}
