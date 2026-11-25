{
  "apiUrl": "http://127.0.0.1:8000",
  "supabaseUrl": "https://lunfjjsfqyedllmwpunj.supabase.co",
  "supabaseAnonKey": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imx1bmZqanNmcXllZGxsbXdwdW5qIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTUxNDM0OTYsImV4cCI6MjExMDcxOTQ5Nn0.e6L6enJQq-B-wQMGS1ze3VhwCfDNejZ3SVO1lqjkMqM",
  "requireLogin": true,
  "devMode": false,
  "hotkeyText": "",
  "hotkeyScreen": "",
  "ocrLangs": "eng",
  "copyDelayMs": 160
}



ENV=dev
# Dev only. The server refuses to start with AUTH_DISABLED=true when ENV=prod.
AUTH_DISABLED=true

# Testing tools (the server refuses to start with these on when ENV=prod).
DEV_MODE=true
# true = canned replies instead of calling Groq, so testing costs nothing.
DEV_FAKE_LLM=false


GROQ_API_KEY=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

TEXT_MODEL=openai/gpt-oss-20b
VISION_MODEL=qwen/qwen3.8-27b
LLM_REASONING_EFFORT=low
MAX_OUTPUT_TOKENS=800

# Leave empty in dev (in-memory counters). REQUIRED in production.
REDIS_URL=

SUPABASE_URL=https://lunfjjsfqyedllmwpunj.supabase.co
SUPABASE_ANON_KEY=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imx1bmZqanNmcXllZGxsbXdwdW5qIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTUxNDM0OTYsImV4cCI6MjExMDcxOTQ5Nn0.e6L6enJQq-B-wQMGS1ze3VhwCfDNejZ3SVO1lqjkMqM
SUPABASE_SERVICE_KEY=sb_secret_G6202lPdwyTizhj3mTUYUg_vuGmtco8


# Only for projects that still use the legacy HS256 secret. Leave empty otherwise.
SUPABASE_JWT_SECRET=

PAYSTACK_SECRET_KEY=sk_test_b5aece6a30838e07fbc624db7a615b08be47ba4a
PAYSTACK_CALLBACK_URL=https://pristine-papaya-ribbon.ngrok-free.dev/payments/done



# ---- Cost protection (defaults shown; tune from your own cost math) ----
MAX_BODY_BYTES=6500000
MAX_IMAGE_BYTES=4000000
MAX_INPUT_CHARS=9000
RATE_USER_PER_MIN=30
RATE_IP_PER_MIN=90
MAX_STREAMS_PER_USER=2
# Total tokens ALL users together may use per day. Also set a hard spend limit in the Groq console.
GLOBAL_DAILY_TOKEN_CEILING=2000000
# true only behind your own reverse proxy that sets X-Forwarded-For (otherwise everyone looks like the proxy's IP)
TRUST_PROXY=false

# ---- Abuse control ----
# true = refuse accounts whose email Supabase says is unconfirmed (also turn on "Confirm email" in Supabase Auth)
REQUIRE_VERIFIED_EMAIL=false
# Free accounts seen from one IP per day: log a warning above WARN, refuse new ones above MAX (0 = never refuse).
# Campus networks share IPs, so leave MAX at 0 until you have seen real numbers in the logs.
WARN_ACCOUNTS_PER_IP_DAY=10
MAX_ACCOUNTS_PER_IP_DAY=0
