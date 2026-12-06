# Deploying the Lysten API (VPS + HTTPS)

What runs: **Caddy** (HTTPS, public) -> **api** (FastAPI, private) -> **Redis** (private).
Think of Caddy as the reception desk: it handles the certificate and passes visitors to the API.
Only ports 80 and 443 are open to the world. Your data of value (profiles, payments) lives in
Supabase; Redis holds only usage counters and the answer cache, so losing it is low-stakes.

## 1. Before the server
- A small Ubuntu VPS (1-2 GB RAM is enough to start) and a domain you control.
- DNS: an **A record** `api.yourdomain.com` -> the server's IP. Wait until it resolves.
- Supabase, new project: run `schema.sql` in the SQL editor (it now includes the payment function).
- Supabase, existing project (plans were still called Student): run `migrations/002_tier_names.sql` ONCE, BEFORE you deploy this version.
  It renames old plans in the history, moves Student members to Go/Lite/Max by the plan they last paid for, and replaces the payment function.
- Supabase, existing project that already ran 003 (stacking): run `migrations/004_one_subscription.sql` ONCE, BEFORE you deploy this version
  (one active subscription, no stacking, no purchase bonus). Order for an old project: 002, 003, 004.
- Supabase, existing project that already ran 004: run `migrations/005_price_versions.sql` ONCE, BEFORE you deploy this version
  (renewals move onto the newest plan; a refunded renewal is found by tier). It changes nothing until you reprice a plan.

## 2. Server setup (once)
```bash
ssh root@SERVER_IP
apt update && apt install -y docker.io docker-compose-v2 ufw
ufw allow OpenSSH && ufw allow 80 && ufw allow 443 && ufw --force enable
```

## 3. Copy the project and configure
From your PC (PowerShell), inside the folder that contains `backend`:
```powershell
scp -r backend root@SERVER_IP:/srv/lysten
```
(Do not copy `.venv` or your dev `.env`; the downloaded zip already leaves them out.) On the server:
```bash
cd /srv/lysten
cp .env.prod.example .env.prod
sed -i "s/^REDIS_PASSWORD=.*/REDIS_PASSWORD=$(openssl rand -hex 24)/" .env.prod
nano .env.prod        # domain, Groq, (OpenRouter: VISION_API_KEY), Supabase, Paystack keys
chmod 600 .env.prod
```

## 4. Start
```bash
docker compose --env-file .env.prod up -d --build
docker compose --env-file .env.prod logs -f api     # Ctrl+C to leave
```
The API refuses to start if a required setting is missing or a dev flag is on, and says which.
Caddy gets the HTTPS certificate on its own the first time (needs DNS ready, ports 80/443 open).

## 5. Check it works
```bash
curl https://api.yourdomain.com/health     # {"ok":true}
curl https://api.yourdomain.com/ready      # {"ok":true}  (also proves Redis is reachable)
curl -i https://api.yourdomain.com/me      # 401, not 200: login is enforced
curl -i https://api.yourdomain.com/docs    # 404: docs are off in production
curl -i https://api.yourdomain.com/dev/state   # 404: dev tools are off
```
Then sign in from the desktop app (point its API URL at your domain) and run one text action,
one screenshot action and press Stop mid-answer. In the logs you should see one `usage {...}` line each.

## 6. Paystack (when ready for live money)
- Dashboard -> Settings -> API & Webhooks: webhook URL `https://api.yourdomain.com/payments/webhook`.
- Switch `PAYSTACK_SECRET_KEY` to the live key in `.env.prod`, then `docker compose --env-file .env.prod up -d`.
- Make one small real payment yourself first (the Go daily plan, KSh 20).
- Also add the `refund.processed` event to that webhook, and test one refund: the payload must contain `data.transaction_reference`.
- Watch the logs for `could not be applied: refund it` (two checkouts raced; the second payment gave nothing).

## 7. Monitoring and routine
- Uptime monitor (UptimeRobot, 5-minute interval) on `https://api.yourdomain.com/keepalive`. It checks the API and also reads Supabase,
  which keeps a free Supabase project from being paused for inactivity (free projects pause after a week of low database activity).
  `/ready` is the same check for Redis only. Upgrading Supabase to a paid plan removes the pausing altogether.
- Set the hard spend limit in the Groq console AND in every other provider you use (OpenRouter dashboard: credit and per-key limit; Google: billing budget).
  When OpenRouter runs out of credit the stand-in model takes over by itself and the logs show `CRITICAL ... 402`.
- `curl https://api.yourdomain.com/health` shows `"vision": {"model": ..., "host": ..., "fallback": ...}` and `text_host`: check they name the providers you meant.
- Update: upload the new files, then `docker compose --env-file .env.prod up -d --build`.
- Watch for `many free accounts from one IP` and `answer cut off` warnings in `docker compose logs api`.

## Changing a price
Never edit the price of a plan that people already bought: the upgrade credit is worked out from the price stored
for their plan, so an edit would quietly change what they are credited. Instead:
1. In `app/limits.py` add `"retired": True` to the old plan and add a new plan of the same tier with a new key
   (for example `pro_monthly_v2`, new price). Keep the old entry for as long as anyone can still be on it.
2. In `schema.sql` add the new plan to the `values (...)` list in `plan_info()` (keep the old row), and point
   `plan_of_tier()` at the new key. Put the same two edits in a new migration (`006_...sql`) for the live database.
3. Run `pytest`. `test_plan_tables_agree` fails if `limits.py` and the SQL list disagree.
4. Deploy the migration first, then the app.
What happens next: new buyers see only the new plan. Checkouts started before the change still pay the price they
were quoted and are granted the old plan. Existing subscribers stay on the old plan until their next renewal or
upgrade, and a renewal moves them to the new plan and price.

## Good to know
- Two API workers keep small in-memory caches, so a plan change can take up to ~20 seconds to show
  in every request. The payment page already says "in a few seconds".
- Redis is capped at 256 MB with no eviction on purpose: counters must never be dropped silently.


## Switching the screenshot reader to OpenRouter (v20.1)
1. Create an OpenRouter account, add a little credit, make a key. In `.env.prod`: `VISION_BASE=https://openrouter.ai/api/v1`, `VISION_API_KEY=<key>`,
   `VISION_MODEL=qwen/qwen3.6-35b-a3b`, `VISION_FALLBACK_MODEL=qwen/qwen3.8-27b` (the stand-in uses your Groq key).
2. Before deploying, compare readers on 30-50 of your own screenshots (backend folder, both keys exported):
   `python tools/vision_bench.py shots/ --candidate "or|https://openrouter.ai/api/v1|VISION_API_KEY|qwen/qwen3.6-35b-a3b|none" --candidate "groq|https://api.groq.com/openai/v1|GROQ_API_KEY|qwen/qwen3.8-27b|none"`
   Open `bench_report.md`. If the cheaper reader misreads numbers or handwriting too often, do not switch.
3. `docker compose --env-file .env.prod up -d --build`, ask one question about a screenshot, then read the log line tagged `read`: about 2-4k tokens in
   and under about 800 out. Much more out means the model still thinks while reading.
4. After a week, put your own averages into `python tools/cost_check.py` (see its header) and read the Max and Pro rows.
5. Roll back: empty `VISION_BASE` and `VISION_API_KEY`, set `VISION_MODEL=qwen/qwen3.8-27b`, restart.

## Turnstile bot check on sign-up and sign-in (v21.2)
Stops scripts creating free accounts by the hundred. The app asks Cloudflare for a token, sends it to Supabase with the sign-up / sign-in / "send a code" call, and Supabase checks it. This server only hosts the small page (`GET /captcha`) the app opens to get the token.

Do it in this order, or every sign-in fails:
1. Cloudflare dashboard > Turnstile > Add widget. Hostname: your API domain (the one in `apiUrl`). Mode: Managed. Copy the **site key** and the **secret key**.
2. Put the site key in `.env` as `TURNSTILE_SITE_KEY`, then restart the API. Open `https://YOUR-API-DOMAIN/captcha` in a browser: it must show "Checking that you are human" and then go quiet.
3. Set `"captcha": true` in the desktop `config.json`, build, and ship that version of the app. (Before Supabase is switched on, it still works: Supabase ignores the token.)
4. Supabase > Authentication > Attack Protection > Enable CAPTCHA protection > Cloudflare Turnstile > paste the **secret key** > Save. Do this only once members run the app from step 3.
5. Test with a new email: sign up, sign in, "Send a new code", "Forgot password". Each one should work, and show a small check window only if Cloudflare wants a click.

Old app versions (no token) are refused by Supabase after step 4. Ask people to update first, or wait until they have.
To test on your own computer first, leave `TURNSTILE_SITE_KEY` empty with `ENV=dev` (always-pass test key) and use Cloudflare's matching test secret `1x0000000000000000000000000000000AA` in Supabase on a test project.
