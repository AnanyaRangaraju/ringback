# Ringback

**You say what you need. It makes the call.**

Ringback is an AI voice agent that phones a business for you. It gets through the phone menu, waits on hold, handles the conversation, and checks with you before agreeing to anything you didn't approve. Then it texts you the result.

▶ **Demo video:** `public/demo.mp4` (also linked in the site header)

In this demo, the business is played by a second AI, so you can watch a full call without phoning anyone.

## Three ways to try it

1. **Watch Ringback make the call:** a second AI plays the business, and both sides speak with natural Gemini voices.
2. **Be the business yourself:** talk to Ringback live through your microphone (Gemini Live API). Interrupt it, push back, offer a different time, and watch it check with you.
3. **Watch a sample call:** a pre-recorded call that needs no API key, so the site always has a working demo.

And the **eval scorecard** (`/evals.html`) shows how it does across a suite of tricky simulated calls, failures included.

## What it shows

- **Planning:** turns a spoken or typed request into a call brief: the goal, what's already approved, what it may share, and when it must check back. If something critical is missing, it asks one question first.
- **Phone handling:** picks the right phone-menu option (with real DTMF tones), waits through hold, and says up front that it's an AI.
- **Human in the loop:** when the business offers something outside the brief, the agent puts them on hold and asks you, with tappable options or your voice.
- **Guardrails:** never invents your details, only shares approved facts, has a hard turn limit, and keeps prompts on the server.
- **Outcome:** reads the details back, hangs up, and shows a result card, an SMS-style summary and a full agent trace.

## Architecture

```
Browser (vanilla JS)                         Serverless function  /api/agent
 ├─ Pipelined call loop  ───────────────────▶ plan        → call brief (JSON)
 │   (next turn + its audio generate          setup       → simulated business with one complication
 │    while the current line plays)           agent       → {continue | press_key | ask_user | end_call}
 ├─ Web Audio: voices, ringback, DTMF, hold   business    → receptionist's next line
 │                                            tts         → natural voice (Gemini TTS, 24 kHz PCM)
 └─ Live mode (live.js)                       live_token  → short-lived Gemini Live token
     AudioWorklet mic → 16 kHz PCM ──WebSocket──▶ Gemini Live API ──▶ 24 kHz PCM → gapless player
     tools: ask_client, end_call · barge-in · voice-to-voice latency meter

GitHub Action "Run evals" → evals/run.mjs → public/evals/results.json → /evals.html
```

## Deploy (about 10 minutes, free)

### 1. Get a free Gemini API key
1. Go to https://aistudio.google.com/apikey and sign in with Google.
2. Click **Create API key** and copy it.
3. Don't add billing to that project. Then the key stays on the free tier and can never charge you; if the free limit is hit, the site tells visitors to watch the sample call instead.

### 2. Put the code on GitHub
1. Create a new repository on GitHub called `ringback`.
2. Click **uploading an existing file**, drag in everything from this folder, and commit.

### 3a. Deploy on Vercel
1. In Vercel: **Add New → Project → Import** your `ringback` repo.
2. Framework preset: **Other**. Leave build settings empty.
3. Under **Environment Variables**, add `GEMINI_API_KEY` = your key.
4. Click **Deploy**. Your link looks like `https://ringback-xxxx.vercel.app`.

### 3b. Or deploy on Netlify
1. **Add new site → Import an existing project →** pick the repo.
2. Netlify reads `netlify.toml`, so no build settings are needed.
3. **Site configuration → Environment variables:** add `GEMINI_API_KEY`, then redeploy.

### 4. Finishing touches
- In `public/index.html`, change the **GitHub** link (`id="githubLink"`) to your repo URL.
- Optional: add a custom domain like `ringback.ananyarangaraju.com` in your host's Domains settings.

## Run the evals (GitHub Actions)

1. In your GitHub repo: **Settings → Secrets and variables → Actions → New repository secret**. Name it `GEMINI_API_KEY` and paste your key.
2. Go to the **Actions** tab, pick **Run evals**, and click **Run workflow** (2 calls per scenario is the default).
3. It takes about 30 to 45 minutes on the free tier (requests are paced to stay under the rate limit). When it finishes, it commits `public/evals/results.json`, your host redeploys, and the scorecard fills in on the home page and `/evals.html`.

Scenarios live in `evals/scenarios.mjs`. Each one pairs a request with a curveball the business must throw and the client's private wishes. Add your own and rerun.

## Run locally

```bash
npm run dev:mock                       # no key needed, uses the scripted call
GEMINI_API_KEY=your-key npm run dev    # real model
# open http://localhost:3000
```

## Settings (environment variables)

| Variable | Default | What it does |
|---|---|---|
| `GEMINI_API_KEY` | (required for live mode) | Your Gemini key |
| `GEMINI_MODEL` | tries `gemini-3.5-flash-lite`, then `gemini-flash-latest` | Pin a specific model |
| `TTS_MODEL` | tries `gemini-3.1-flash-tts-preview`, then `gemini-2.5-flash-preview-tts` | Voice model for AI-vs-AI calls |
| `LIVE_MODEL` | tries `gemini-3.1-flash-live-preview`, then `gemini-2.5-flash-native-audio-preview-12-2025` | Model for live voice mode |
| `LIVE_SESSIONS_PER_HOUR` | 8 | Live voice sessions per visitor per hour |
| `RATE_LIMIT_PER_10_MIN` | 120 | Requests per visitor per 10 minutes |
| `DAILY_REQUEST_LIMIT` | 3000 | Requests per server instance per day |

## Notes

- Voice works best in Chrome or Edge. In other browsers you can type, and the agent's lines still appear in the transcript.
- Live mode: use headphones, otherwise the mic can hear Ringback's own voice and interrupt it. You can also type your lines.
- If the free voice quota runs out mid-call, it switches to the browser's built-in voices and says so on screen.
- "Watch a sample call" plays a pre-recorded call with no API calls, so the site always has a working demo.
- Google may use free-tier Gemini API traffic to improve its products, so the demo shouldn't be used with real personal details.
- A production version would put the same agent loop on a real phone line (Twilio or SIP through LiveKit/Pipecat).

Built by [Ananya Rangaraju](https://ananyarangaraju.com).
