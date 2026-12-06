import os

from dotenv import load_dotenv

load_dotenv()


def _flag(name: str, default: str = "false") -> bool:
    return os.getenv(name, default).strip().lower() in ("1", "true", "yes")


class Settings:
    env = os.getenv("ENV", "dev")
    # true = the app is never told the exact allowances (counts left, caps, token budget): plans are described in words instead, and a
    # member only learns "plenty" / "low", or that today's allowance is used up. Makes the limits harder to probe and game.
    hide_limits = _flag("HIDE_LIMITS", "false")
    auth_disabled = _flag("AUTH_DISABLED")
    # Testing tools. Both are refused at startup when ENV=prod.
    dev_mode = _flag("DEV_MODE")
    dev_fake_llm = _flag("DEV_FAKE_LLM")  # canned replies, no Groq calls, no cost

    groq_api_key = os.getenv("GROQ_API_KEY", "")
    groq_base = os.getenv("GROQ_BASE", "https://api.groq.com/openai/v1")
    # Where each kind of model is called (any OpenAI-compatible API). Default: Groq for both.
    # Google AI Studio (Gemini): TEXT_BASE=https://generativelanguage.googleapis.com/v1beta/openai  TEXT_API_KEY=<AI Studio key>
    _text_base = (os.getenv("TEXT_BASE") or "").rstrip("/")
    _text_key = os.getenv("TEXT_API_KEY") or ""
    _vision_base = (os.getenv("VISION_BASE") or "").rstrip("/")
    _vision_key = os.getenv("VISION_API_KEY") or ""

    @property
    def text_base(self) -> str:
        return (self._text_base or self.groq_base).rstrip("/")

    @property
    def text_api_key(self) -> str:
        """The Groq key is only ever sent to Groq: with another TEXT_BASE you must set TEXT_API_KEY."""
        return self._text_key or (self.groq_api_key if self.text_base == self.groq_base.rstrip("/") else "")

    @property
    def vision_base(self) -> str:
        return (self._vision_base or self.groq_base).rstrip("/")

    @property
    def vision_api_key(self) -> str:
        """Same rule: the Groq key never travels to another provider (OpenRouter, Google, ...)."""
        explicit = self._vision_key or os.getenv("OPENROUTER_API_KEY") or ""
        return explicit or (self.groq_api_key if self.vision_base == self.groq_base.rstrip("/") else "")

    # ---- Screenshot reading: stand-in model, reasoning, OpenRouter privacy (v19) ----
    # A second vision model takes over by itself when the first is rate limited, down, out of credit, refuses the key or does not
    # know the model (and only before any text has been sent). Empty = no stand-in. Its provider defaults to Groq.
    vision_fallback_model = os.getenv("VISION_FALLBACK_MODEL", "")

    @property
    def vision_fallback_base(self) -> str:
        return (os.getenv("VISION_FALLBACK_BASE", "") or self.groq_base).rstrip("/")

    @property
    def vision_fallback_key(self) -> str:
        explicit = os.getenv("VISION_FALLBACK_API_KEY") or ""
        return explicit or (self.groq_api_key if self.vision_fallback_base == self.groq_base.rstrip("/") else "")

    # Reading a screenshot is copying: it does not need to think, and hidden reasoning tokens are billed as output.
    # "none" = no thinking. Direct answers about a picture (a chart, a drawing) may think a little. Empty = send no reasoning setting.
    vision_read_reasoning = os.getenv("VISION_READ_REASONING", "none")
    vision_reasoning = os.getenv("VISION_REASONING", "low")
    # OpenRouter only. "deny" = only providers that promise not to store or train on prompts: screenshots can hold personal data.
    openrouter_data_collection = os.getenv("OPENROUTER_DATA_COLLECTION", "deny")
    openrouter_zdr = _flag("OPENROUTER_ZDR")  # true = zero-data-retention endpoints only (fewer providers)
    openrouter_providers = [x.strip() for x in os.getenv("OPENROUTER_PROVIDERS", "").split(",") if x.strip()]

    # Used when the text model is rate limited (429). Empty = on Groq the sibling model, elsewhere nothing.
    text_fallback_model = os.getenv("TEXT_FALLBACK_MODEL", "")
    text_model = os.getenv("TEXT_MODEL") or os.getenv("TEXT_MODEL_FAST") or "openai/gpt-oss-20b"  # TEXT_MODEL_FAST: the same setting under another name
    # Text model per plan. Empty = use TEXT_MODEL. Pro defaults to the larger model of the same family,
    # so prompts and reasoning behave the same way. Visual analysis uses VISION_MODEL on every plan.
    go_text_model = os.getenv("GO_TEXT_MODEL", "")
    lite_text_model = os.getenv("LITE_TEXT_MODEL", "")
    max_text_model = os.getenv("MAX_TEXT_MODEL") or os.getenv("TEXT_MODEL_PRO", "")  # empty = the same model as Pro (see text_model_for)
    pro_text_model = os.getenv("PRO_TEXT_MODEL") or os.getenv("TEXT_MODEL_PRO") or "openai/gpt-oss-120b"  # TEXT_MODEL_PRO: Max and Pro together
    vision_model = os.getenv("VISION_MODEL", "qwen/qwen3.8-27b")
    # The text model that answers a question about a screenshot, after the vision model has read it. Empty = the plan's normal text model.
    # Set it to compare a different model on screenshots without changing what answers highlighted text.
    solve_text_model = os.getenv("SOLVE_TEXT_MODEL", "")
    # Extra instructions appended to the assistant's style, e.g. a customer-care role: "You are the support assistant for Acme. Our hours are ..."
    persona = os.getenv("ASSISTANT_PERSONA", "").strip()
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
    # Waiting line in front of each model (see pacer.py). JSON: {"<provider>": {"rpm": requests per minute, "tpm": tokens per minute}}, per model.
    # The provider name is "Groq", "OpenRouter", or the host of the base URL (e.g. "generativelanguage.googleapis.com"). Take the numbers from YOUR limits page
    # (Groq console, Google AI Studio) and set them a little lower. A provider that is not listed is not paced. PACE_LIMITS={} turns it off.
    pace_max_wait = float(os.getenv("PACE_MAX_WAIT", "25"))  # seconds a request may wait in line before the user is told it is busy

    @property
    def pace_limits(self) -> dict:
        import json
        raw = os.getenv("PACE_LIMITS")
        if raw is None:
            return {"Groq": {"rpm": 28, "tpm": 7500}}  # Groq's free plan: 30 requests and 8,000 tokens a minute per model, as published when this was written
        try:
            return json.loads(raw) or {}
        except ValueError:
            return {}

    # All Free-plan users together may use this many tokens a day (EAT), so they cannot use up what paying members need.
    # 0 = 40% of GLOBAL_DAILY_TOKEN_CEILING.
    free_pool_daily_tokens = int(os.getenv("FREE_POOL_DAILY_TOKENS", "0"))

    @property
    def free_pool_cap(self) -> int:
        return self.free_pool_daily_tokens or int(self.global_daily_token_ceiling * 0.4)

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

    # Cloudflare Turnstile (bot check on sign-up / sign-in). Only the PUBLIC site key lives here: it is printed on the /captcha page the desktop app opens.
    # The SECRET key goes into Supabase (Auth > Attack Protection), never into this server. In dev, empty = Cloudflare's always-pass test key.
    turnstile_site_key = os.getenv("TURNSTILE_SITE_KEY", "").strip()

    paystack_secret = os.getenv("PAYSTACK_SECRET_KEY", "")
    paystack_callback_url = os.getenv("PAYSTACK_CALLBACK_URL", "")
    # A paid checkout that cannot be applied (two raced) is refunded through Paystack by itself, and you are told.
    auto_refund_unapplied = os.getenv("AUTO_REFUND_UNAPPLIED", "true").lower() in ("1", "true", "yes")
    # Slack/Discord incoming-webhook URL. Gets a message whenever money needs a human (failed refund, bad amount).
    alert_webhook_url = os.getenv("ALERT_WEBHOOK_URL", "")


    def text_model_for(self, tier: str) -> str:
        return {
            "go": self.go_text_model or self.text_model,
            "lite": self.lite_text_model or self.text_model,
            "max": self.max_text_model or self.pro_text_model or self.text_model,
            "pro": self.pro_text_model or self.text_model,
        }.get(tier, self.text_model)

    @property
    def all_text_models(self) -> set[str]:
        return {self.text_model_for(t) for t in ("free", "go", "lite", "max", "pro")} | ({self.solve_text_model} if self.solve_text_model else set())


settings = Settings()
