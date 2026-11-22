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

    supabase_url = os.getenv("SUPABASE_URL", "").rstrip("/")
    supabase_anon_key = os.getenv("SUPABASE_ANON_KEY", "")
    supabase_service_key = os.getenv("SUPABASE_SERVICE_KEY", "")
    supabase_jwt_secret = os.getenv("SUPABASE_JWT_SECRET", "")

    paystack_secret = os.getenv("PAYSTACK_SECRET_KEY", "")
    paystack_callback_url = os.getenv("PAYSTACK_CALLBACK_URL", "")


settings = Settings()
