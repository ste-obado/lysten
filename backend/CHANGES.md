# Backend upgrade: cost protection (round 1)

| Protection | Where |
|---|---|
| Input caps: total text (9000 chars), image size (4 MB decoded) and real-image check, request body 6.5 MB | `main.validate`, `guard.check_image`, middleware |
| Chat history capped by the server: last 6 messages, 2000 chars each (clipped, not rejected) | `main.Msg`, `ActReq` |
| Output cap per action (incl. hidden reasoning), scaled for rewrite/translate | `actions.MAX_OUT`, `max_tokens_for` |
| Daily token budget per tier (60k / 250k / 500k), reserved up front, settled to real usage | `limits.reserve_tokens`, `settle_tokens` |
| Global daily token ceiling -> 503 `capacity` | `limits.reserve_tokens`, `GLOBAL_DAILY_TOKEN_CEILING` |
| Rate limit per user (30/min) and per IP (90/min) -> 429 `rate` + Retry-After | `guard.rate_limit` |
| Max 2 active streams per user -> 429 `busy` | `guard.acquire_stream` |
| Stop / disconnect: provider stream closed, books settled, nothing charged if no answer reached the user | `main.act` (`finally`, shielded) |
| Redis counters atomic (INCRBY + guaranteed expiry, never negative) | `store.RedisKV` |
| One usage log line per request (hashed user, tokens, ms, status, finish reason) | `main.log_usage` |

## Desktop app must handle
- 429 `{"detail":{"code":"limit","counter":"tokens",...}}`: daily token budget reached (new counter name).
- 429 `{"detail":{"code":"rate"|"busy","message":...}}` + `Retry-After` header.
- 503 `{"detail":{"code":"capacity",...}}`: service-wide ceiling reached.
- `/me` now also returns `tokens: {used, limit, left}`.


# Round 2: profile, settings, account, abuse control

## New endpoints (all need login, all rate-limited)
| Endpoint | What it does |
|---|---|
| `GET /profile` | id, email, email_verified, display_name, tier, expires_at |
| `PATCH /profile` | `{"display_name": "..."}` (max 60, cleaned; empty clears). Cannot touch tier or expiry |
| `GET /settings` | theme, language, text_size, actions_collapsed, hotkey (defaults filled in) |
| `PATCH /settings` | send only what changed; invalid values are refused and change nothing |
| `GET /payments/history` | the user's own payments with plan label |
| `POST /account/delete` | `{"confirm": "DELETE"}`; an active paid plan also needs `"keep_going_with_active_plan": true` (409 `active_plan` otherwise) |
| `GET /me` | now also returns `display_name` |

## Abuse control
- `REQUIRE_VERIFIED_EMAIL=true` -> `/v1/act` and `/v1/revision-pack` return 403 `verify_email` for unconfirmed emails.
- Free accounts per IP per day are counted. Logged above `WARN_ACCOUNTS_PER_IP_DAY`; refused (429 `abuse`) only if `MAX_ACCOUNTS_PER_IP_DAY` > 0.

## Run in Supabase (SQL editor) before using the new endpoints
The two `alter table ... add column` lines at the top of the profiles section in `schema.sql`
(display_name, settings). Without them, profile/settings saves will fail.

## Still manual
- Hard spend limit in the Groq console.
- `schema.sql` does not contain your `process_successful_payment` function (db.py calls it). Add your working copy to the file so a fresh database can be rebuilt.

# Round 3: deployment

- `Dockerfile` hardened (non-root user, healthcheck, graceful shutdown), `docker-compose.yml` (api + Redis + Caddy HTTPS),
  `Caddyfile` (streaming-safe, 7 MB body cap, security headers), `.dockerignore`, `.env.prod.example`, `DEPLOY.md`.
- Production now refuses to start unless Groq, Supabase, Paystack keys are set and the Paystack callback is https.
- `/ready` checks Redis. `/docs` and `/openapi.json` are off in production.
- Fix: the per-request `usage` log lines were being dropped by Python's default logging level. They now print.
