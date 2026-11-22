# Lysten AI Pointer

Highlight text anywhere (or drag over the screen), press a shortcut, and get AI actions in a small floating window.
Desktop app: **Electron**. Backend: **FastAPI** (LLM proxy on Groq, Supabase Auth, Redis counters, Paystack payments).

```
lysten/
  backend/    FastAPI API, tests, schema.sql, Dockerfile
  desktop/    Electron app (tray, hotkeys, OCR, UI)
  docker-compose.yml   API + Redis for production
```

## Run it locally (Windows / PowerShell)

Backend
```powershell
cd backend
python -m venv .venv; .\.venv\Scripts\Activate.ps1
pip install -r requirements.txt
copy .env.example .env        # set GROQ_API_KEY; keep AUTH_DISABLED=true for dev
uvicorn app.main:app --reload
python -m pytest              # 22 tests
```
Desktop
```powershell
cd desktop
npm install
npm start                     # config.json defaults: local API, no login
```
Shortcuts: **Ctrl+Shift+Space** = act on highlighted text. **Ctrl+Shift+S** = drag over the screen to read it.
Change them in `desktop/config.json`.

> If the folder is synced by OneDrive, `npm install` and the Electron build can fail on file locks. Keep `node_modules` outside synced folders or pause sync while installing.

## What was built (the eight steps)

1. **Real accounts and data.** Supabase email/password sign-in in the app (session stored encrypted with the OS keychain).
   FastAPI verifies the token (HS256 secret if set, otherwise Supabase's `/auth/v1/user`, cached 60 s).
   `AUTH_DISABLED` is dev-only: the server refuses to start with it on when `ENV=prod`. Tables in `backend/schema.sql`.
2. **Limits and counters.** One config in `backend/app/limits.py`. Redis counters reset at midnight East Africa Time
   (weekly counter on the ISO week). Failed AI calls are refunded. The cache serves short Define/Translate/Explain
   lookups (50 characters or less) free of charge. Never cached: long text, screenshots, chat.
3. **Fast capture and streaming.** The app lives in the tray with a pre-built hidden window. One persistent hidden
   PowerShell sends Ctrl+C / Ctrl+V (no process launch per keystroke, no native modules). Your clipboard is restored.
   Answers stream token by token over SSE; the backend keeps warm connections to Groq.
4. **Replace in place.** Rewrite, Fix grammar, Make formal, Shorten: the result is pasted over your selection in the original app.
5. **Screen extraction.** Drag a region, OCR runs on your machine (Tesseract.js). Clean text goes to the cheap text model;
   "Extract text" shows it instantly with no server call. Unclear OCR shows a hint. Visual actions (copy as table/CSV, explain
   chart, M-Pesa receipt) send a downscaled JPEG to the vision model. A Reader Mode tip appears when copying fails.
6. **More actions.** Check fine print, Reply options, Extract data, Debug code; Revision pack (flashcards or quiz from your
   history); Custom actions (your own saved prompts); typed questions with short follow-up memory; Export/Import history.
7. **Payments.** Paystack hosted checkout (M-Pesa or card). The app opens the checkout in the browser; **only a verified webhook**
   grants a plan: signature check (HMAC-SHA512), re-verification with Paystack, amount and currency check, and a unique
   payment reference so retries cannot grant twice. Buying the same tier again extends the expiry. Expired plans fall back to Free.
8. **Polish.** Your logo as app/tray/installer icons, light and dark themes, first-run login, installer config (electron-builder).

### Tiers (as set in `limits.py`)

| | Free | Student (KSh 20 day / 99 week / 299 month) | Pro (KSh 799 / month) |
|---|---|---|---|
| Text actions per day (OCR screen reads count here) | 30 | 100 | 200 |
| Screenshots per day | no separate cap | 15 (up to 5 visual) | no separate cap |
| Visual analyses | 3 per week | 5 per day | 20 per day |

How requests are counted: typed/selection = 1 text. Screen read via OCR = 1 text + 1 screenshot. Visual analysis = 1 screenshot + 1 visual.

## Dev mode (for testing)

Turn it on in the backend `.env`:
```
DEV_MODE=true          # unlocks the /dev tools and debug info
DEV_FAKE_LLM=true      # optional: canned replies, no Groq key and no cost
```
and keep `"devMode": true` in `desktop/config.json`. The app then shows a **DEV** tag and a **Dev** tab:

- **Switch tier** to Free, Student or Pro without paying, to test every limit and screen.
- **Reset usage** clears today's and this week's counters.
- **Simulate payment** runs the real grant path (payment record, plan, expiry, extension) without Paystack.
- **Debug line** under each answer: model, source, time to first word, total time, or "served from cache".

Safety: the dev routes answer 404 unless `DEV_MODE=true` and `ENV` is not `prod`. The server refuses to start in production with
`DEV_MODE`, `DEV_FAKE_LLM` or `AUTH_DISABLED` on. Release builds ship `"devMode": false` (`config.example.json`), and the CI workflow
builds from that file. For real Paystack tests, use your Paystack test keys and send a test webhook from their dashboard.

## Going live

1. **Supabase**: create a project, run `backend/schema.sql`, enable email sign-in. Copy the URL, anon key, service key.
2. **Backend `.env`**: `ENV=prod`, `AUTH_DISABLED=false`, Groq key, Supabase keys, `PAYSTACK_SECRET_KEY`,
   `PAYSTACK_CALLBACK_URL=https://YOUR-API/payments/done`. Deploy with `docker compose up -d --build` behind HTTPS
   (Caddy or Nginx; for Nginx keep `proxy_buffering off` on `/v1/act` so streaming works). Keep it on an always-on host.
3. **Paystack dashboard**: set the webhook URL to `https://YOUR-API/payments/webhook`. Test with test keys first.
4. **Desktop**: copy `config.example.json` to `config.json`, fill in `apiUrl`, `supabaseUrl`, `supabaseAnonKey`,
   `requireLogin: true`. Then build on each system: `npm run dist:win` (on Windows) and `npm run dist:linux` (on Linux).
   Output goes to `desktop/dist` as `Lysten-Setup.exe`, `Lysten.AppImage` and `lysten_amd64.deb`.
   Before building, replace the placeholder author email and homepage in `desktop/package.json` (the .deb needs them).
5. Test each installer on a clean machine.

## Website downloads (Windows and Linux)

- `website/download.html` is a standalone page you can put on your site. It detects the visitor's system, marks
  the right download, and shows install notes (including the SmartScreen warning and Linux commands).
- **Easiest publishing:** push the project to GitHub, add repository variables `API_URL`, `SUPABASE_URL`,
  `SUPABASE_ANON_KEY` (Settings, Secrets and variables, Variables), then push a tag: `git tag v0.1.0 && git push --tags`.
  `.github/workflows/release.yml` builds Windows and Linux on GitHub's own machines and attaches the three files to a Release.
- In `download.html`, set `RELEASES` to `https://github.com/YOUR-USER/YOUR-REPO/releases/latest/download`. The file
  names never change, so the links keep working for every new version.
- The installers are not code-signed yet, so Windows shows a SmartScreen warning. A signing certificate removes it later.

## Known limits and things to check

- **The desktop app was not run here** (no display). Its JavaScript passes a syntax check; the backend has 22 passing tests.
  Expect a first round of small fixes when you run it on Windows.
- **Hotkey timing:** `copyDelayMs` (160) waits for you to release the shortcut keys before Ctrl+C is sent. Raise it if copy
  sometimes fails; lower it if you want it snappier.
- **Platforms.** Windows is the main target. Linux works on X11 with `xdotool` installed (the .deb installs it for you).
  On Wayland, or without `xdotool`, Lysten cannot press Ctrl+C/Ctrl+V for the user: it reads what they already copied
  and Replace leaves the result on the clipboard. Global shortcuts and screen capture on Wayland, and the tray icon on
  GNOME (needs an AppIndicator extension), are untested. macOS has a basic fallback. "Start at login" is Windows only.
- **Models:** Qwen3.8-27B is a preview model on Groq. Prices and availability can change; models are set by `.env`.
  `LLM_REASONING_EFFORT` is sent to gpt-oss only; clear it if Groq rejects the parameter.
- **Tesseract.js** downloads its language data on first use (needs internet once). Add Swahili with `"ocrLangs": "eng+swa"`.
- **Not built yet:** Shelf (multi-source context), Voice (Whisper in, Orpheus out), cloud sync, accessibility-API text reading.
- Redis is required in production, otherwise limits reset on every restart.
