# Ringback

**You say what you need. It makes the call.**

Ringback is an AI voice agent that phones a business for you. It gets through the phone menu, waits on hold, handles the conversation, and checks with you before agreeing to anything you didn't approve. Then it texts you the result.

▶ **Demo video:** `public/demo.mp4` (also linked in the site header)

In this demo, the business is played by a second AI, so you can watch a full call without phoning anyone.

## What it shows

- **Planning:** turns a spoken or typed request into a call brief: the goal, what's already approved, what it may share, and when it must check back. If something critical is missing, it asks one question first.
- **Phone handling:** picks the right phone-menu option (with real DTMF tones), waits through hold, and says up front that it's an AI.
- **Human in the loop:** when the business offers something outside the brief, the agent puts them on hold and asks you, with tappable options or your voice.
- **Guardrails:** never invents your details, only shares approved facts, has a hard turn limit, and keeps prompts on the server.
- **Outcome:** reads the details back, hangs up, and shows a result card, an SMS-style summary and a full agent trace.

## Architecture

```
Browser (vanilla JS)                      Serverless function  /api/agent
 ├─ Web Speech API: speech in/out   ─────▶ op: plan      → call brief (JSON)
 ├─ Web Audio: ringback, DTMF, hold        op: setup     → simulated business with one complication
 └─ Call loop + UI                         op: agent     → {continue | press_key | ask_user | end_call}
                                           op: business  → receptionist's next line
                                           Gemini · server-side prompts · size checks · rate limits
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
| `RATE_LIMIT_PER_10_MIN` | 120 | Requests per visitor per 10 minutes |
| `DAILY_REQUEST_LIMIT` | 3000 | Requests per server instance per day |

## Notes

- Voice works best in Chrome or Edge. In other browsers you can type, and the agent's lines still appear in the transcript.
- "Watch a sample call" plays a pre-recorded call with no API calls, so the site always has a working demo.
- Google may use free-tier Gemini API traffic to improve its products, so the demo shouldn't be used with real personal details.
- A production version would put the same agent loop on a real phone line (Twilio or SIP through LiveKit/Pipecat).

Built by [Ananya Rangaraju](https://ananyarangaraju.com).
