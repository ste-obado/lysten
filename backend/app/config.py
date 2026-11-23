import os

from dotenv import load_dotenv

load_dotenv()


def _flag(name: str, default: str = "false") -> bool:
    return os.getenv(name, default).strip().lower() in ("1", "true", "yes")


class Settings:
    env = os.getenv("ENV", "dev")
    auth_disabled = _flag("AUTH_DISABLED")
    # Testing tools. Both are refused at startup when ENV=prod.
    dev_mode = _flag("DEV_MODE")
    dev_fake_llm = _flag("DEV_FAKE_LLM")  # canned replies, no Groq calls, no cost

    groq_api_key = os.getenv("GROQ_API_KEY", "")
    groq_base = os.getenv("GROQ_BASE", "https://api.groq.com/openai/v1")
    text_model = os.getenv("TEXT_MODEL", "openai/gpt-oss-20b")
    vision_model = os.getenv("VISION_MODEL", "qwen/qwen3.8-27b")
    reasoning_effort = os.getenv("LLM_REASONING_EFFORT", "low")
    max_output_tokens = int(os.getenv("MAX_OUTPUT_TOKENS", "800"))

    redis_url = os.getenv("REDIS_URL", "")

    # Cost protection (all tunable from the environment).
    max_body_bytes = int(os.getenv("MAX_BODY_BYTES", "6500000"))      # whole request
    max_image_bytes = int(os.getenv("MAX_IMAGE_BYTES", "4000000"))    # decoded screenshot
    max_input_chars = int(os.getenv("MAX_INPUT_CHARS", "9000"))       # text + question + history together
    rate_user_per_min = int(os.getenv("RATE_USER_PER_MIN", "30"))
    rate_ip_per_min = int(os.getenv("RATE_IP_PER_MIN", "90"))
    max_streams_per_user = int(os.getenv("MAX_STREAMS_PER_USER", "2"))
    # Spend ceiling: total tokens all users together may use per day (EAT). Set from your own cost math.
    global_daily_token_ceiling = int(os.getenv("GLOBAL_DAILY_TOKEN_CEILING", "2000000"))
    # Free-tier abuse control. Verified email: only enforced if Supabase reports the email unconfirmed.
    require_verified_email = _flag("REQUIRE_VERIFIED_EMAIL")
    # Several free accounts from one network in a day. Campuses share IPs, so this only LOGS by default;
    # set MAX_ACCOUNTS_PER_IP_DAY above 0 to start refusing new free accounts beyond that number.
    warn_accounts_per_ip = int(os.getenv("WARN_ACCOUNTS_PER_IP_DAY", "10"))
    max_accounts_per_ip_day = int(os.getenv("MAX_ACCOUNTS_PER_IP_DAY", "0"))
    # Set true only when running behind your own reverse proxy that sets X-Forwarded-For.
    trust_proxy = _flag("TRUST_PROXY")

    supabase_url = os.getenv("SUPABASE_URL", "").rstrip("/")
    supabase_anon_key = os.getenv("SUPABASE_ANON_KEY", "")
    supabase_service_key = os.getenv("SUPABASE_SERVICE_KEY", "")
    supabase_jwt_secret = os.getenv("SUPABASE_JWT_SECRET", "")

    paystack_secret = os.getenv("PAYSTACK_SECRET_KEY", "")
    paystack_callback_url = os.getenv("PAYSTACK_CALLBACK_URL", "")


settings = Settings()
