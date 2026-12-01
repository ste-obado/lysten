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
nano .env.prod        # domain, Groq, Supabase, Paystack keys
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
- Set the hard spend limit in the Groq console.
- Update: upload the new files, then `docker compose --env-file .env.prod up -d --build`.
- Watch for `many free accounts from one IP` and `answer cut off` warnings in `docker compose logs api`.

## Good to know
- Two API workers keep small in-memory caches, so a plan change can take up to ~20 seconds to show
  in every request. The payment page already says "in a few seconds".
- Redis is capped at 256 MB with no eviction on purpose: counters must never be dropped silently.
