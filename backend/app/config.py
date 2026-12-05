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
    # Text model per plan. Empty = use TEXT_MODEL. Max and Pro default to the larger model of the same family,
    # so prompts and reasoning behave the same way. Visual analysis uses VISION_MODEL on every plan.
    go_text_model = os.getenv("GO_TEXT_MODEL", "")
    lite_text_model = os.getenv("LITE_TEXT_MODEL", "")
    max_text_model = os.getenv("MAX_TEXT_MODEL", "openai/gpt-oss-120b")  # Max answers with the large model too
    pro_text_model = os.getenv("PRO_TEXT_MODEL", "openai/gpt-oss-120b")
    vision_model = os.getenv("VISION_MODEL", "qwen/qwen3.8-27b")
    # ---- Where the screenshot is read (the vision model) ----
    # Text answers always go to Groq. The vision model can live on another OpenAI-compatible provider
    # (OpenRouter, Google, ...): set VISION_BASE, VISION_API_KEY and VISION_MODEL. Leave them empty and the
    # vision model stays on Groq exactly as before.
    # A second vision model takes over by itself when the first is rate limited, down, out of credit or refuses the key
    # (before any answer text has been sent). Empty = no stand-in.
    vision_fallback_model = os.getenv("VISION_FALLBACK_MODEL", "")
    # Reasoning for the vision model. Reading a screenshot is copying, so it does not need to think: "none" saves
    # the hidden reasoning tokens (billed as output). Direct answers about a picture (a chart, a drawing) may think a little.
    # Empty = send no reasoning setting at all.
    vision_read_reasoning = os.getenv("VISION_READ_REASONING", "none")
    vision_reasoning = os.getenv("VISION_REASONING", "low")
    # OpenRouter only. "deny" = only providers that promise not to store or train on prompts. Students' screenshots
    # can hold personal data, so this is on by default. OPENROUTER_PROVIDERS = optional comma list, tried in this order.
    openrouter_data_collection = os.getenv("OPENROUTER_DATA_COLLECTION", "deny")
    openrouter_zdr = _flag("OPENROUTER_ZDR")  # true = zero-data-retention endpoints only (fewer providers)
    openrouter_providers = [x.strip() for x in os.getenv("OPENROUTER_PROVIDERS", "").split(",") if x.strip()]
    reasoning_effort = os.getenv("LLM_REASONING_EFFORT", "low")
    max_output_tokens = int(os.getenv("MAX_OUTPUT_TOKENS", "3000"))
    # Who solves a question typed about a screenshot: "text" = the vision model only reads the screenshot into text and the reasoning text model
    # solves it (the same path a highlighted question takes); "vision" = the vision model reads and answers in one call.
    solve_reasoning_effort = os.getenv("SOLVE_REASONING_EFFORT", "medium")  # the text model's effort when it answers from a screenshot (the default is "low" for everything else)
    screen_solver = os.getenv("SCREEN_SOLVER", "text")
    max_transcript_tokens = int(os.getenv("MAX_TRANSCRIPT_TOKENS", "1500"))
    max_image_chat_tokens = int(os.getenv("MAX_IMAGE_CHAT_TOKENS", "2500"))  # answers about a screenshot: the vision model thinks before it writes
    max_doc_tokens = int(os.getenv("MAX_DOC_TOKENS", "3000"))  # full documents (Word/PDF requests) need room

    redis_url = os.getenv("REDIS_URL", "")

    # Cost protection (all tunable from the environment).
    max_body_bytes = int(os.getenv("MAX_BODY_BYTES", "6500000"))      # whole request
    max_image_bytes = int(os.getenv("MAX_IMAGE_BYTES", "4000000"))    # decoded screenshot
    max_input_chars = int(os.getenv("MAX_INPUT_CHARS", "12000"))       # text + question + history together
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
    # A paid checkout that cannot be applied (two raced) is refunded through Paystack by itself, and you are told.
    auto_refund_unapplied = os.getenv("AUTO_REFUND_UNAPPLIED", "true").lower() in ("1", "true", "yes")
    # Slack/Discord incoming-webhook URL. Gets a message whenever money needs a human (failed refund, bad amount).
    alert_webhook_url = os.getenv("ALERT_WEBHOOK_URL", "")


    @property
    def vision_base(self) -> str:
        return (os.getenv("VISION_BASE", "") or self.groq_base).rstrip("/")

    @property
    def vision_key(self) -> str:
        """The Groq key is only ever used for Groq: it is never sent to another provider."""
        explicit = os.getenv("VISION_API_KEY") or os.getenv("OPENROUTER_API_KEY")
        if explicit:
            return explicit
        return self.groq_api_key if self.vision_base == self.groq_base.rstrip("/") else ""

    @property
    def vision_fallback_base(self) -> str:
        return (os.getenv("VISION_FALLBACK_BASE", "") or self.groq_base).rstrip("/")

    @property
    def vision_fallback_key(self) -> str:
        explicit = os.getenv("VISION_FALLBACK_API_KEY")
        if explicit:
            return explicit
        return self.groq_api_key if self.vision_fallback_base == self.groq_base.rstrip("/") else ""

    def text_model_for(self, tier: str) -> str:
        return {
            "go": self.go_text_model or self.text_model,
            "lite": self.lite_text_model or self.text_model,
            "max": self.max_text_model or self.text_model,
            "pro": self.pro_text_model or self.text_model,
        }.get(tier, self.text_model)

    @property
    def all_text_models(self) -> set[str]:
        return {self.text_model_for(t) for t in ("free", "go", "lite", "max", "pro")}


settings = Settings()
