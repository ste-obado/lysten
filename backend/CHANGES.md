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

## Documents (round 6)
- Asking for a Word/PDF file sends `doc: true`: the model writes a complete Markdown document (title, sections,
  tables) with up to `MAX_DOC_TOKENS` (default 2500) tokens. Short follow-ups are told to refer to the previous answer.
- **Payment history** logs Supabase's real error and returns a clear 502 instead of a bare 500.
- `tests/test_sql.py` runs the SQL in a throwaway Postgres (`pip install pgserver "psycopg[binary]"`); skipped if not installed.
- Keep your own `.env`: it is not included in this zip.
- (Round 6 also had stacking purchases and a purchase bonus. Both are replaced by round 7 below.)


# Round 7: one active subscription, no stacking

**Run `migrations/004_one_subscription.sql` once in the Supabase SQL editor (after 003), then restart the backend.**
Fresh databases: `schema.sql` already has everything.

Principle: one active subscription per user, one set of daily allowances, no stacking. Users can renew or upgrade,
but cannot buy several subscriptions to multiply what they get.

| The user has | Buys | What happens |
|---|---|---|
| nothing (or an ended plan) | any plan | **Start**: the plan begins now |
| Pro, plenty of time left | Pro again | **Refused at checkout** (409 `already_active`, with `renew_after`) |
| Pro, in the last 3 days (Lite: last 2.3 days, Go: last 8 h) | Pro again | **Extend**: same plan, runs longer. The daily allowance is NOT doubled |
| Max | Pro | **Upgrade**: Pro starts now and REPLACES Max. The unused value of Max is credited as extra Pro days |
| Pro | Max | **Scheduled downgrade**: paid now, starts when Pro ends. One slot; a second is refused (409 `already_scheduled`) |
| a plan | anything, but the plan ended | quota of the ended plan is gone; the new plan starts fresh |
| | payment fails / is not verified | nothing is granted (unchanged: only a verified payment grants anything) |
| | payment refunded | takes back exactly what that payment gave (see below) |

**Upgrade credit** = remaining time x (old price per day / new price per day), at most one extra period.
Example: Max with 30 days left -> Pro gives 30 days + 11.2 days. Lite with 7 days left -> Max gives 30 + 9.9 days.

**Refunds** (`refund.processed`): refunding the payment that started the running plan ends it (a scheduled plan then
starts straight away); refunding an extension takes only that extra time back; refunding a scheduled plan cancels it.
A refund never goes below the current plan's end, and works once per payment.

**Daily allowances never add up** - they are counted per day (Redis) for the ONE running plan and expire with the day.
The purchase bonus (`quota_bonuses`, `BONUS_CAP`, `bonus_text`/`bonus_visual` in `remaining`) is removed.

## Database
`subscriptions` = `profiles` (tier, plan_id, tier_expires_at, plan_ref, next_plan, next_ref). `payment_transactions` = `payments`
(+ `effect`, `granted_secs`, `refunded_at`). `quota_ledger` = new `subscription_events`: one row for every start, extend,
upgrade, schedule and revoke, with the payment reference. Daily quota counters stay in Redis (they are per day, not a balance).

## API changes the desktop app should know
- `GET /payments/quote?plan=...` -> `{action: start|extend|upgrade|schedule, starts_at, new_expires_at, credit_days}`, or 409.
  Use it to label the button ("Renew", "Upgrade to Pro", "Switch to Max after this plan ends") before paying.
- `POST /payments/checkout` now refuses duplicates BEFORE any money is taken: 409 `{"detail": {"code": "already_active",
  "expires_at", "renew_after"}}` or `{"code": "already_scheduled", "scheduled_plan"}`; on success it also returns the quote fields.
- `/me` and `/profile`: new `plan` (plan id) and `scheduled` (`null` or `{plan, tier, tier_name, days, starts_at}`).
  `expires_at` is when the running plan ends. `current_ends_at` (same value) and `queued` (the scheduled plan as a list of 0
  or 1) are kept only so older builds do not break.
- `/me` `remaining` no longer has `bonus_text` / `bonus_visual`.
- `/payments/history` rows have `effect`.

## What to know before running the migration
- Members who stacked plans under 003 are converted to what they have NOW: the highest banked plan runs, and ALL their
  remaining banked time is kept on it (nobody loses time they paid for). Run once; the old bank is emptied.
- Unused purchase-bonus balances stop working (the table is left in place, unused; drop `quota_bonuses` when you like).
- A paid payment is never discarded: if two checkouts race and the rules refuse the second, it is recorded as `unapplied`,
  grants nothing and logs `payment ... could not be applied: refund it` - refund it in Paystack (the refund webhook then does nothing).
- `unapplied` / webhook-after-race extensions are the only way a same-plan purchase can land outside the renewal window.

## Code
`app/subscription.py` holds the rules (pure, tested). `schema.sql` / migration 004 have the same rules for Supabase;
`tests/test_sql.py` runs both on the same purchase sequences and checks they agree. `limits.py` has `TIER_RANK`,
`RENEW_WINDOW_DAYS`.

## Keep-alive
`GET /keepalive` does one tiny read of Supabase (`db.ping`). Point the uptime monitor at it: the API stays awake and a free Supabase project is not paused for inactivity. 503 if Supabase cannot be reached.

## Quiz answers
The system prompt now says: never guess an answer to a question you were not shown; "are you sure" means re-check against the question, not just agree or repeat; a bare "give the answer" gets answers only, numbered. The screenshot prompt does the same.

## Screenshot transcript and OCR note
- A typed request about a screenshot (chat + image) asks the vision model to begin with `<<SCREEN>> ...exact text... <<END>>`. `app/screenblock.py`
  removes that block from the stream (the user never sees it) and sends it as `{"type":"screen_text","text":...}` before `done`. The app keeps it
  as the screenshot's text, so later questions need no new image. If the model ignores the format, everything is shown as the answer.
- Text read by OCR (`source: screen_ocr`) now carries a note: it may be misread, you were given text and not the image, and if part of it looks
  garbled, say so and suggest asking again with the image instead of guessing.


## v18
- "The AI is busy" no longer covers every failure. app/llm.py retries 429/5xx/timeouts twice before the first byte (honours Retry-After), and on a 429
  retries on the sibling model (Groq limits are per model). Errors carry a kind (rate, too_large, network, auth) and the app says which. Tests: tests/test_llm_retry.py.
- A second try after an empty answer now thinks less (reasoning "low"), because empty answers are often reasoning that used up the output cap.
- `actions_collapsed` now defaults to False (actions open). APP_VERSION corrected (it still said v14).


## v19: cheaper screenshot reading, 5 analyses a day on Free, Max on the large model

### What changed
- **The screenshot reader can live on OpenRouter.** Text answers still go to Groq. New settings `VISION_BASE`, `VISION_API_KEY`,
  `VISION_MODEL` point the vision model at another OpenAI-compatible provider. Leave them empty and nothing changes: the vision
  model stays on Groq. The Groq key is never sent to another provider (a missing `VISION_API_KEY` is an error, not a fallback to the Groq key).
- **Automatic stand-in.** `VISION_FALLBACK_MODEL` (default in `.env.prod.example`: the Groq Qwen you use today) takes over when the vision
  provider is rate limited, down, out of credit (402), refuses the key (401/403) or does not know the model (404). Only before any text
  reached the app, so a user never sees an answer twice. Text models are unchanged (the sibling-model retry on 429 still applies).
- **No hidden thinking while reading.** The first stage only copies text out of the screenshot, so it now sends reasoning "none"
  (`VISION_READ_REASONING`). On Groq's Qwen this was probably the biggest cost: hidden reasoning tokens are billed as output at $4 per 1M.
  Direct answers about a picture (a chart) use `VISION_REASONING=low`. If a provider rejects the setting, the request is repeated once without it.
- **Privacy on OpenRouter.** Requests ask only for providers that do not store or train on prompts (`OPENROUTER_DATA_COLLECTION=deny`).
  `OPENROUTER_ZDR` and `OPENROUTER_PROVIDERS` give stricter control. Do not use Google's free quota for screenshots: Google may use free-tier
  content to improve its products, and its terms bar apps likely to be used by under-18s on the unpaid tier.
- **New limits.** Free now gets 5 screen analyses a day (it was 3 a week). One kind of cap everywhere (per day), growing with every plan:

| Plan | Text/day | Screenshots/day | Screen analyses/day | Token budget/day | Text model |
|---|---|---|---|---|---|
| Free | 30 | no cap | **5** (was 3/week) | 90k (was 60k) | gpt-oss-20b |
| Go | 60 | 14 (was 8) | **6** (was 3) | 150k (was 120k) | gpt-oss-20b |
| Lite | 80 | 18 (was 12) | **7** (was 4) | 200k (was 180k) | gpt-oss-20b |
| Max | 120 | 26 (was 20) | **8** (was 6) | 300k | **gpt-oss-120b** (was 20b) |
| Pro | 200 | no cap | 20 | 500k | gpt-oss-120b |

  Free's token budget went up because 5 analyses use roughly 40-50k tokens. The screenshot cap is never below the analysis cap, because every analysis also counts as a screenshot.
- `GLOBAL_DAILY_TOKEN_CEILING` is 6M in `.env.prod.example` (it was 2M, which stops the whole service after about 220 analyses a day).
- Out-of-credit (402) is now reported to the user as "the AI service is not available, we have been told" instead of a generic error, and is logged critical.
- `/health` shows which host and model read screenshots, so a wrong `.env` is visible at once.
- Fixed a misleading comment: screenshots are reserved at 4500 tokens (the code was right, the comment said 1500). The reservation is replaced by the real count afterwards.

### Cost: please read before you deploy
`python tools/cost_check.py` prints the worst case (a member uses EVERY limit EVERY day) from `app/limits.py`. Prices and token counts are my
estimates; replace them with your own averages from the `usage {...}` log lines. At about KSh 130 per dollar:

| | Groq Qwen today (thinking on) | OpenRouter Qwen3.6 35B, reasoning off |
|---|---|---|
| One full screen analysis (read + answer) | about KSh 1.3 | about KSh 0.3 |

| Plan | Worst case, long answers | Margin | Worst case, usual answers | Margin |
|---|---|---|---|---|
| Go (KSh 20/day) | 5.7/day | 71% | 3.6/day | 82% |
| Lite (KSh 99/week) | 51/week | 47% | 32/week | 67% |
| Max (KSh 299/month) | 375/month | **-28%** | 232/month | 21% |
| Pro (KSh 799/month) | 692/month | 12% | 435/month | 44% |
| Free | 3.5/day | no revenue | 2.2/day | no revenue |

**Max is the tight one**, because Max now answers with gpt-oss-120b. A member who maxes every limit every single day for 30 days, with long
answers, would cost more than they pay. Most members use a small part of their limits, but check your real averages after a week. If Max stays
negative, the options are: lower Max text from 120 to 100 per day, lower Max analyses, raise the Max price (see "Changing a price" in DEPLOY.md), or
use `--typical` numbers once your logs show they are right.

### Before you switch the reader to OpenRouter
Run `tools/vision_bench.py` on 30-50 of your own screenshots (see the file header). Qwen3.6 35B A3B only has 3B active parameters, so it can
misread handwriting or dense maths more than a larger model. Stage 2 answers from the text that stage 1 read, so a wrong digit there is a wrong answer.
If the benchmark is not good enough, keep `VISION_BASE` empty (Groq) and still enjoy the reasoning-off saving.

### New files
`tools/cost_check.py` (worst-case cost per plan), `tools/vision_bench.py` (compare readers on your screenshots),
`tests/test_vision_route.py` (routing, key safety, failover, reasoning, one end-to-end run), `tests/test_tools.py`.
130 tests pass.

### The desktop app
No change needed. It already shrinks screenshots to 1568 px wide JPEG before sending, and it already knows the `visual_day` counter.
One thing to do by hand: if your privacy text in `lib/legal.js` names Groq as the only AI provider, add OpenRouter (and the fallback) as processors of screenshots.
