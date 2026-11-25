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

# Round 4: model per plan

- `PRO_TEXT_MODEL` (default `openai/gpt-oss-120b`) and optional `STUDENT_TEXT_MODEL` (empty = same as free). Free and Student use `TEXT_MODEL`.
- Visual analysis (`VISION_MODEL`) is the same on every plan.
- The short-answer cache key now includes the model, so one plan never receives another plan's cached answer.
- To keep paid plans on the small model, set `PRO_TEXT_MODEL=` (empty).

# Round 5: contract fixes with the desktop app, and screenshot questions

- `GET /settings` now also returns `saved`: the keys the user really saved. The desktop only adopts those, so a new account no longer overwrites the device's own choices with defaults.
- Default `theme` is now `system` (matches the desktop). Hotkey check accepts the punctuation keys the app can record (; / [ ] etc.).
- `POST /v1/act` with `action: "chat"` can now include a screenshot (`image_b64`): the vision model looks at the image and answers the typed request. It is charged like other screenshot actions (shot + visual analysis).
- The chat prompt tells the model it cannot create files: for "give me a PDF" it writes the content and the app saves the file.

# Round 6: plan names Go / Lite / Max / Pro

Each paid plan is now its own tier with its own limits. Prices and lengths are unchanged.

| Plan | Price | Length | Text/day | Screenshots/day | Visual analyses/day | Token budget/day | Text model |
|---|---|---|---|---|---|---|---|
| Free | - | - | 30 | no cap | 3 per WEEK | 60k | small |
| Go | KSh 20 | 1 day | 60 | 8 | 3 | 120k | small |
| Lite | KSh 99 | 7 days | 80 | 12 | 4 | 180k | small |
| Max | KSh 299 | 30 days | 120 | 20 | 6 | 300k | small |
| Pro | KSh 799 | 30 days | 200 | no cap | 20 | 500k | large (gpt-oss-120b) |

Worst case if a member uses every limit every single day (my token estimates, about KSh 130 per dollar, before Paystack fees):
Go about KSh 3 of 20, Lite about KSh 25 of 99, Max about KSh 160 of 299, Pro about KSh 530 to 710 of 799.
Real use is far lower. Check the `usage` log lines after a few weeks and adjust the table (`app/limits.py`).

## What changed
- Plan ids: `go_daily`, `lite_weekly`, `max_monthly`, `pro_monthly`. Old ids (`student_*`) still verify for payments already in flight, and old history rows show the new labels.
- A member saved as `student` before the rename is treated as Lite, never dropped to Free.
- `/plans` returns each plan's `name` and a `tier_names` map; `/me` and `/profile` return `tier_name`.
- Model per plan: `GO_`, `LITE_`, `MAX_`, `PRO_TEXT_MODEL` (empty = `TEXT_MODEL`). `STUDENT_TEXT_MODEL` is gone.
- `schema.sql` now contains the `process_successful_payment` function (it was only in your Supabase project before).

## Run in Supabase BEFORE deploying this version
`migrations/002_tier_names.sql` (once). Tested on a real Postgres: Students moved by last plan, history renamed,
payments grant once, extend the same plan, restart on a plan change, old plan names still accepted, unknown plans refused.
