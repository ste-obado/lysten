import base64
import hashlib
import hmac
import json
import os

os.environ["AUTH_DISABLED"] = "true"
os.environ["RATE_USER_PER_MIN"] = "1000"  # rate limiting has its own tests below
os.environ["RATE_IP_PER_MIN"] = "1000"

import pytest
from fastapi.testclient import TestClient

from app import db, main, payments
from app.config import settings
from app.limits import TIERS
from app.store import kv

client = TestClient(main.app)
UID = "dev-user"
# Smallest thing that passes the server's "is this really a JPEG" check.
JPEG = base64.b64encode(b"\xff\xd8\xff\xe0" + b"0" * 32).decode()


@pytest.fixture(autouse=True)
def fresh(monkeypatch):
    kv.d.clear()
    db._mem_profiles.clear()
    db._mem_payments.clear()
    db._mem_payment_rows.clear()
    db._mem_events.clear()
    db._pcache.clear()
    calls = {"n": 0}

    async def fake_stream(model, messages, max_tokens=None, usage=None):
        calls["n"] += 1
        calls["model"] = model
        for part in ("Hello ", "world"):
            yield part

    monkeypatch.setattr(main, "stream_chat", fake_stream)

    async def fake_complete(model, messages, max_tokens=None, usage=None):
        return 'noise [{"q":"What is X?","a":"Y"},{"q":"Z?","a":"W"}] more'

    monkeypatch.setattr(main, "complete", fake_complete)
    settings.paystack_secret = "sk_test_secret"
    monkeypatch.setattr(settings, "hide_limits", False)  # these tests read the exact counters; tests/test_hide_limits.py covers the hidden mode
    return calls


def events(resp):
    return [json.loads(l[6:]) for l in resp.text.split("\n") if l.startswith("data: ")]


def act(**kw):
    body = {"action": "explain", "source": "selection", "text": "some long text " * 5}
    body.update(kw)
    return client.post("/v1/act", json=body)


def test_stream_and_remaining(fresh):
    r = act()
    ev = events(r)
    assert "".join(e["t"] for e in ev if e["type"] == "delta") == "Hello world"
    done = ev[-1]
    assert done["type"] == "done" and done["remaining"]["text_day"]["used"] == 1
    assert fresh["model"] == settings.text_model


def test_free_text_limit_then_429():
    for _ in range(TIERS["free"]["text"]):
        assert act().status_code == 200
    r = act()
    assert r.status_code == 429 and r.json()["detail"]["counter"] == "text"


def test_cache_is_free_and_short_only(fresh):
    act(action="define", text="osmosis")
    assert fresh["n"] == 1
    r = act(action="define", text="Osmosis")  # same after normalising
    assert events(r)[-1]["cached"] is True and fresh["n"] == 1
    assert kv.d[next(k for k in kv.d if k.startswith("u:") and ":text:" in k)][0] == 1  # only one charge
    act(action="define", text="x" * 80)
    act(action="define", text="x" * 80)
    assert fresh["n"] == 3  # long text is never cached


def test_visual_limit_free_is_3_per_day(fresh):
    for _ in range(3):
        assert act(action="explain_chart", source="screen_visual", text="", image_b64=JPEG).status_code == 200
    assert fresh["model"] == settings.vision_model
    r = act(action="explain_chart", source="screen_visual", text="", image_b64=JPEG)
    assert r.status_code == 429 and r.json()["detail"]["counter"] == "visual"


def test_old_ocr_source_counts_as_a_text_action_only():
    act(source="screen_ocr")
    rem = events(act(source="screen_ocr"))[-1]["remaining"]
    assert rem["text_day"]["used"] == 2 and rem["visual_day"]["used"] == 0
    assert "shots_day" not in rem  # there is no separate "screen reads" allowance any more


def test_max_screen_analyses_are_35_per_day():
    db._mem_profiles[UID] = {"tier": "max", "tier_expires_at": db.datetime.now(db.timezone.utc) + db.timedelta(days=1)}
    for _ in range(35):
        assert act(action="copy_table", source="screen_visual", text="", image_b64=JPEG).status_code == 200
    r = act(action="copy_table", source="screen_visual", text="", image_b64=JPEG)
    assert r.status_code == 429 and r.json()["detail"]["counter"] == "visual"


def test_failure_refunds(monkeypatch):
    async def boom(model, messages, max_tokens=None, usage=None):
        raise RuntimeError("down")
        yield  # pragma: no cover

    monkeypatch.setattr(main, "stream_chat", boom)
    ev = events(act())
    assert ev[-1]["type"] == "error"
    assert events(client.post("/v1/act", json={"action": "chat", "source": "typed", "instruction": "hi"}))[-1]["type"] == "error"
    assert client.get("/me").json()["remaining"]["text_day"]["used"] == 0


def test_validation():
    assert act(action="nope").status_code == 400
    assert act(action="explain", text="  ").status_code == 400
    assert act(action="explain_chart", source="screen_visual", text="", image_b64=None).status_code == 400
    assert act(action="explain", image_b64=JPEG).status_code == 400
    assert act(action="custom", instruction="").status_code == 400
    assert client.post("/v1/act", json={"action": "chat", "source": "typed", "instruction": "hi"}).status_code == 200


def test_revision_pack():
    r = client.post("/v1/revision-pack", json={"kind": "flashcards", "items": [{"text": "a", "answer": "b"}]})
    assert r.status_code == 200 and len(r.json()["cards"]) == 2


def sign(body: bytes) -> str:
    return hmac.new(settings.paystack_secret.encode(), body, hashlib.sha512).hexdigest()


def post_webhook(ref, sig=None):
    body = json.dumps({"event": "charge.success", "data": {"reference": ref}}).encode()
    return client.post("/payments/webhook", content=body, headers={"x-paystack-signature": sig or sign(body)})


def test_webhook_rejects_bad_signature():
    assert post_webhook("r1", sig="bad").status_code == 401


def test_webhook_grants_plan_once_and_extends(monkeypatch):
    async def verified(ref):
        return {"status": "success", "currency": "KES", "amount": 29900,
                "metadata": {"user_id": UID, "plan": "max_monthly"}}

    monkeypatch.setattr(payments, "verify_transaction", verified)
    assert post_webhook("r1").status_code == 200
    first = client.get("/me").json()
    assert first["tier"] == "max" and first["tier_name"] == "Max" and first["limits"]["text"] == 120
    assert post_webhook("r1").status_code == 200  # retry: no double grant
    assert client.get("/me").json()["expires_at"] == first["expires_at"]
    assert post_webhook("r2").status_code == 200  # a second purchase extends from the old expiry
    assert client.get("/me").json()["expires_at"] > first["expires_at"]


def test_webhook_rejects_wrong_amount(monkeypatch):
    async def cheap(ref):
        return {"status": "success", "currency": "KES", "amount": 100,
                "metadata": {"user_id": UID, "plan": "pro_monthly"}}

    monkeypatch.setattr(payments, "verify_transaction", cheap)
    post_webhook("r9")
    assert client.get("/me").json()["tier"] == "free"


def test_expired_plan_falls_back_to_free():
    db._mem_profiles[UID] = {"tier": "pro", "tier_expires_at": db.datetime.now(db.timezone.utc) - db.timedelta(seconds=1)}
    assert client.get("/me").json()["tier"] == "free"


def test_prod_refuses_auth_disabled():
    settings.env = "prod"
    try:
        with pytest.raises(RuntimeError):
            with TestClient(main.app):
                pass
    finally:
        settings.env = "dev"


# ---------------- dev mode ----------------
import asyncio

from app import llm


@pytest.fixture
def dev(monkeypatch):
    monkeypatch.setattr(settings, "dev_mode", True)
    monkeypatch.setattr(settings, "env", "dev")


def test_dev_routes_are_404_unless_enabled():
    assert client.get("/dev/state").status_code == 404
    assert client.post("/dev/tier", json={"tier": "pro"}).status_code == 404
    assert client.get("/me").json()["dev"] is False


def test_dev_routes_stay_off_in_prod_even_if_flag_set(monkeypatch):
    monkeypatch.setattr(settings, "dev_mode", True)
    monkeypatch.setattr(settings, "env", "prod")
    assert client.get("/dev/state").status_code == 404
    assert client.get("/me").json()["dev"] is False


def test_dev_set_tier_and_reset_usage(dev):
    assert client.get("/me").json()["dev"] is True
    r = client.post("/dev/tier", json={"tier": "lite", "days": 2}).json()
    assert r["tier"] == "lite" and r["remaining"]["text_day"]["limit"] == 75
    act()
    assert client.get("/dev/state").json()["remaining"]["text_day"]["used"] == 1
    assert client.post("/dev/reset-usage").json()["remaining"]["text_day"]["used"] == 0
    assert client.post("/dev/tier", json={"tier": "free"}).json()["tier"] == "free"


def test_dev_simulate_payment_grants_and_extends(dev):
    first = client.post("/dev/simulate-payment", json={"plan": "lite_weekly"}).json()
    assert first["tier"] == "lite"
    second = client.post("/dev/simulate-payment", json={"plan": "lite_weekly"}).json()
    assert second["expires_at"] > first["expires_at"]
    assert client.post("/dev/simulate-payment", json={"plan": "nope"}).status_code == 400


def test_dev_debug_info_only_in_dev(dev):
    done = events(act())[-1]
    assert done["debug"]["model"] == settings.text_model and "total_ms" in done["debug"]


def test_no_debug_info_when_dev_off():
    assert "debug" not in events(act())[-1]


def test_fake_llm_needs_no_key_and_needs_dev_mode(monkeypatch):
    monkeypatch.setattr(settings, "groq_api_key", "")
    monkeypatch.setattr(settings, "dev_fake_llm", True)

    async def collect():
        return "".join([c async for c in llm.stream_chat("m", [{"role": "system", "content": "s"}, {"role": "user", "content": "hello there"}])])

    monkeypatch.setattr(settings, "dev_mode", True)
    assert "[dev reply from m] hello there" in asyncio.run(collect())
    monkeypatch.setattr(settings, "dev_mode", False)  # flag alone does nothing
    with pytest.raises(llm.LLMError):
        asyncio.run(collect())


def test_prod_refuses_dev_flags(monkeypatch):
    monkeypatch.setattr(settings, "env", "prod")
    monkeypatch.setattr(settings, "auth_disabled", False)
    monkeypatch.setattr(settings, "redis_url", "x")
    monkeypatch.setattr(settings, "dev_mode", True)
    with pytest.raises(RuntimeError):
        with TestClient(main.app):
            pass


# ---------- cost-protection upgrades ----------

def test_history_is_capped_server_side(monkeypatch):
    seen = {}

    async def spy(model, messages, max_tokens=None, usage=None):
        seen["messages"] = messages
        yield "ok"

    monkeypatch.setattr(main, "stream_chat", spy)
    hist = [{"role": "user" if i % 2 == 0 else "assistant", "content": f"m{i}" + "x" * 5000} for i in range(20)]
    r = client.post("/v1/act", json={"action": "chat", "source": "typed", "instruction": "hi", "history": hist})
    assert r.status_code == 200
    kept = seen["messages"][1:-1]  # minus system prompt and the new question
    assert len(kept) <= 6 and all(len(m["content"]) <= 2000 for m in kept)
    assert kept[-1]["content"].startswith("m19")  # the most recent ones survive


def test_oversized_input_and_images_are_refused():
    assert act(text="x" * 6000, instruction="y" * 500, history=[]).status_code == 200  # within caps
    old = settings.max_input_chars
    settings.max_input_chars = 100
    try:
        assert act(text="x" * 200).status_code == 413
    finally:
        settings.max_input_chars = old
    big = base64.b64encode(b"\xff\xd8\xff" + b"0" * 5_000_000).decode()
    assert act(action="explain_chart", source="screen_visual", text="", image_b64=big).status_code == 413
    notimg = base64.b64encode(b"hello world, definitely not a jpeg").decode()
    assert act(action="explain_chart", source="screen_visual", text="", image_b64=notimg).status_code == 400
    assert act(action="explain_chart", source="screen_visual", text="", image_b64="@@not base64@@").status_code == 400


def test_output_cap_is_passed_per_action(monkeypatch):
    seen = {}

    async def spy(model, messages, max_tokens=None, usage=None):
        seen["max"] = max_tokens
        yield "ok"

    monkeypatch.setattr(main, "stream_chat", spy)
    act(action="define", text="osmosis")
    short = seen["max"]
    act(action="debug_code", text="print(1)")
    assert short < seen["max"] <= settings.max_output_tokens
    act(action="translate", text="hi")
    small = seen["max"]
    act(action="translate", text="word " * 1000)
    assert small < seen["max"] <= settings.max_output_tokens  # scales with the input, never above the ceiling


def test_daily_token_budget_blocks_with_tokens_counter(monkeypatch):
    kv.d.clear()
    monkeypatch.setitem(TIERS["free"], "tokens_day", 20_000)  # a small budget, so it runs out before the 15-action cap
    big = "word " * 1200  # ~2k tokens in
    codes = [act(text=big).status_code for _ in range(15)]
    assert 429 in codes and codes.index(429) < 14
    r = act(text=big)
    assert r.json()["detail"]["counter"] == "tokens"
    me = client.get("/me").json()
    assert me["tokens"]["left"] <= me["tokens"]["limit"]
    # the refused request must not have been charged as an action
    assert me["remaining"]["text_day"]["used"] == codes.index(429)


def test_tokens_settle_to_real_usage(monkeypatch):
    async def reported(model, messages, max_tokens=None, usage=None):
        usage.update(prompt_tokens=100, completion_tokens=50)
        yield "short answer"

    monkeypatch.setattr(main, "stream_chat", reported)
    act()
    assert client.get("/me").json()["tokens"]["used"] == 150  # not the worst-case reservation


def test_global_spend_ceiling_returns_503():
    old = settings.global_daily_token_ceiling
    settings.global_daily_token_ceiling = 10
    try:
        r = act()
        assert r.status_code == 503 and r.json()["detail"]["code"] == "capacity"
        assert client.get("/me").json()["remaining"]["text_day"]["used"] == 0  # not charged
        assert client.get("/me").json()["tokens"]["used"] == 0
    finally:
        settings.global_daily_token_ceiling = old


def test_rate_limit_per_user():
    old = settings.rate_user_per_min
    settings.rate_user_per_min = 3
    try:
        assert [act().status_code for _ in range(4)] == [200, 200, 200, 429]
        r = act()
        assert r.json()["detail"]["code"] == "rate" and "retry-after" in r.headers
    finally:
        settings.rate_user_per_min = old


def test_active_stream_cap_and_release():
    old = settings.max_streams_per_user
    settings.max_streams_per_user = 1
    try:
        kv.d["st:dev-user"] = (1, None)  # one answer already streaming
        r = act()
        assert r.status_code == 429 and r.json()["detail"]["code"] == "busy"
        assert kv.d["st:dev-user"][0] == 1  # the refused request did not leak a slot
        kv.d.pop("st:dev-user")
        assert act().status_code == 200
        assert kv.d["st:dev-user"][0] == 0  # slot released after the answer finished
    finally:
        settings.max_streams_per_user = old


def test_stop_before_any_output_is_not_charged(monkeypatch):
    import asyncio

    async def stalls(model, messages, max_tokens=None, usage=None):
        raise asyncio.CancelledError()
        yield  # pragma: no cover

    monkeypatch.setattr(main, "stream_chat", stalls)
    try:
        act()
    except BaseException:
        pass
    assert kv.d.get("st:dev-user", (0,))[0] == 0  # stream slot freed
    assert client.get("/me").json()["remaining"]["text_day"]["used"] == 0
    assert client.get("/me").json()["tokens"]["used"] == 0


def test_counters_always_expire_in_memory_store():
    import asyncio
    asyncio.run(kv.incrby("t:k", 5, 100))
    assert kv.d["t:k"][0] == 5 and kv.d["t:k"][1] is not None
    asyncio.run(kv.incrby("t:k", -50, 100))
    assert kv.d["t:k"][0] == 0  # never negative


def test_revision_pack_is_size_capped_and_charges_tokens():
    items = [{"text": "t" * 1500, "answer": "a" * 1500} for _ in range(10)]
    assert client.post("/v1/revision-pack", json={"kind": "quiz", "items": items}).status_code == 413
    r = client.post("/v1/revision-pack", json={"kind": "flashcards", "items": [{"text": "a", "answer": "b"}]})
    assert r.status_code == 200 and client.get("/me").json()["tokens"]["used"] > 0


# ---------- profile, settings, history, deletion, abuse control ----------

def test_profile_read_and_edit():
    r = client.get("/profile").json()
    assert r["tier"] == "free" and r["display_name"] is None and r["email"]
    r = client.patch("/profile", json={"display_name": "  Steve   O  "}).json()
    assert r["display_name"] == "Steve O"  # whitespace cleaned
    assert client.get("/me").json()["display_name"] == "Steve O"
    assert client.patch("/profile", json={"display_name": "x" * 61}).status_code == 422
    assert client.patch("/profile", json={"display_name": ""}).json()["display_name"] is None  # clears it
    # users cannot grant themselves a plan through the profile endpoint
    client.patch("/profile", json={"tier": "pro", "expires_at": "2099-01-01T00:00:00Z"})
    assert client.get("/profile").json()["tier"] == "free"


def test_settings_defaults_patch_and_validation():
    d = client.get("/settings").json()
    assert d == {"theme": "system", "language": "English", "text_size": "medium",
                 "actions_collapsed": False, "hotkey": "", "saved": []}  # nothing saved yet: a client keeps its own choices
    r = client.patch("/settings", json={"theme": "light", "hotkey": "Ctrl+Shift+Space"}).json()
    assert r["theme"] == "light" and r["hotkey"] == "Ctrl+Shift+Space" and r["text_size"] == "medium"
    assert r["saved"] == ["hotkey", "theme"]  # only what the user actually changed
    r = client.patch("/settings", json={"text_size": "large"}).json()
    assert r["theme"] == "light" and r["text_size"] == "large"  # earlier change kept (partial update)
    assert r["saved"] == ["hotkey", "text_size", "theme"]
    assert client.get("/settings").json() == r
    assert client.patch("/settings", json={"theme": "neon"}).status_code == 422
    assert client.patch("/settings", json={"hotkey": "Ctrl+<script>"}).status_code == 422
    assert client.get("/settings").json() == r  # rejected edits change nothing
    for ok in ("CommandOrControl+Shift+;", "Alt+/", "Control+`", "F12", "Ctrl+Shift+["):
        assert client.patch("/settings", json={"hotkey": ok}).status_code == 200, ok  # keys the app can record


def test_settings_do_not_break_plans():
    db._mem_profiles[UID] = {"tier": "lite", "tier_expires_at": db.datetime.now(db.timezone.utc) + db.timedelta(days=1)}
    client.patch("/settings", json={"theme": "light"})
    client.patch("/profile", json={"display_name": "A"})
    assert client.get("/profile").json()["tier"] == "lite"  # tier survives profile/settings writes


def test_payment_history_and_delete_flow(monkeypatch):
    assert client.get("/payments/history").json() == {"payments": []}
    import asyncio
    asyncio.run(db.process_successful_payment("ref_1", UID, "lite_weekly", 99))
    h = client.get("/payments/history").json()["payments"]
    assert len(h) == 1 and h[0]["label"] == "Lite, 1 week" and h[0]["amount_kes"] == 99
    # needs the word DELETE, and an active plan needs an explicit second confirmation
    assert client.post("/account/delete", json={"confirm": "yes"}).status_code == 400
    r = client.post("/account/delete", json={"confirm": "DELETE"})
    assert r.status_code == 409 and r.json()["detail"]["code"] == "active_plan"
    r = client.post("/account/delete", json={"confirm": "DELETE", "keep_going_with_active_plan": True})
    assert r.json() == {"deleted": True}
    assert UID not in db._mem_profiles and client.get("/payments/history").json() == {"payments": []}


def test_unverified_email_is_refused_when_enforced():
    from app.auth import current_user
    main.app.dependency_overrides[current_user] = lambda: {"id": "u2", "email": "a@b.c", "email_verified": False}
    settings.require_verified_email = True
    try:
        r = act()
        assert r.status_code == 403 and r.json()["detail"]["code"] == "verify_email"
        assert client.get("/profile").status_code == 200  # can still see/fix the account
        settings.require_verified_email = False
        assert act().status_code == 200
    finally:
        settings.require_verified_email = False
        main.app.dependency_overrides.clear()


def test_many_free_accounts_from_one_ip(caplog):
    from app.auth import current_user
    old = (settings.max_accounts_per_ip_day, settings.warn_accounts_per_ip)
    settings.max_accounts_per_ip_day, settings.warn_accounts_per_ip = 2, 1
    codes = []
    try:
        for i in range(4):
            main.app.dependency_overrides[current_user] = lambda i=i: {"id": f"acc{i}", "email": "a@b.c", "email_verified": True}
            codes.append(act().status_code)
        main.app.dependency_overrides[current_user] = lambda: {"id": "acc0", "email": "a@b.c", "email_verified": True}
        assert act().status_code == 200  # an account already seen today keeps working
    finally:
        settings.max_accounts_per_ip_day, settings.warn_accounts_per_ip = old
        main.app.dependency_overrides.clear()
    assert codes == [200, 200, 429, 429]


# ---------- deploy safety ----------

def test_ready_endpoint():
    assert client.get("/ready").json() == {"ok": True}


def test_keepalive_reads_supabase_and_reports_failure(monkeypatch):
    calls = []

    async def ok():
        calls.append(1)
        return True

    monkeypatch.setattr(main.db, "ping", ok)
    assert client.get("/keepalive").json() == {"ok": True} and calls == [1]

    async def down():
        raise RuntimeError("supabase down")

    monkeypatch.setattr(main.db, "ping", down)
    r = client.get("/keepalive")
    assert r.status_code == 503 and r.json() == {"ok": False}


def test_keepalive_in_dev_needs_no_supabase():
    assert client.get("/keepalive").json() == {"ok": True}


def test_prod_refuses_to_start_with_missing_settings():
    import asyncio
    saved = {k: getattr(settings, k) for k in ("env", "auth_disabled", "dev_mode", "dev_fake_llm", "redis_url",
             "groq_api_key", "supabase_url", "supabase_service_key", "supabase_anon_key",
             "supabase_jwt_secret", "paystack_secret", "paystack_callback_url")}
    async def start():
        async with main.lifespan(main.app):
            pass
    try:
        settings.env, settings.auth_disabled, settings.dev_mode, settings.dev_fake_llm = "prod", False, False, False
        settings.redis_url = "redis://x"
        settings.groq_api_key = settings.supabase_url = settings.supabase_service_key = ""
        settings.supabase_anon_key = settings.supabase_jwt_secret = ""
        settings.paystack_callback_url = "http://127.0.0.1:8000/payments/done"
        try:
            asyncio.run(start())
            assert False, "should have refused"
        except RuntimeError as e:
            assert "GROQ_API_KEY" in str(e) and "SUPABASE_URL" in str(e) and "https" in str(e)
        settings.groq_api_key, settings.supabase_url = "g", "https://x.supabase.co"
        settings.supabase_service_key, settings.supabase_anon_key = "s", "a"
        settings.paystack_secret, settings.paystack_callback_url = "p", "https://lysten.example/payments/done"
        asyncio.run(start())  # all present: starts
    finally:
        for k, v in saved.items():
            setattr(settings, k, v)


# ---------- model per plan ----------

def _set_tier(tier):
    db._pcache.clear()  # get_profile caches for a few seconds
    db._mem_profiles[UID] = {"tier": tier, "tier_expires_at": db.datetime.now(db.timezone.utc) + db.timedelta(days=1)}


def test_each_plan_uses_its_text_model(monkeypatch):
    seen = []

    async def spy(model, messages, max_tokens=None, usage=None):
        seen.append(model)
        yield "ok"

    monkeypatch.setattr(main, "stream_chat", spy)
    for t in ("go", "lite", "max"):
        monkeypatch.setattr(settings, f"{t}_text_model", "")
    monkeypatch.setattr(settings, "pro_text_model", "big-model")
    for tier in ("free", "go", "lite", "max", "pro"):
        _set_tier(tier)
        act()
    assert seen == [settings.text_model] * 3 + ["big-model"] * 2  # Max answers with the same larger model as Pro by default
    _set_tier("pro")
    seen.clear()
    act(action="explain_chart", source="screen_visual", text="", image_b64=JPEG)
    assert seen == [settings.vision_model]  # visual analysis is the same model on every plan


def test_cache_never_crosses_plans(monkeypatch):
    seen = []

    async def spy(model, messages, max_tokens=None, usage=None):
        seen.append(model)
        yield f"answer from {model}"

    monkeypatch.setattr(main, "stream_chat", spy)
    monkeypatch.setattr(settings, "pro_text_model", "big-model")
    _set_tier("free")
    act(action="define", text="osmosis")
    act(action="define", text="osmosis")  # second free request: from cache, no model call
    assert seen == [settings.text_model]
    _set_tier("pro")
    r = act(action="define", text="osmosis")
    assert seen == [settings.text_model, "big-model"]  # pro did not get the small model's cached answer
    assert "big-model" in r.text



# ---------- typed request about a screenshot ----------

def test_typed_question_can_include_the_screenshot(monkeypatch):
    seen = {}

    async def spy(model, messages, max_tokens=None, usage=None):
        seen.update(model=model, messages=messages, max=max_tokens)
        yield "ok"

    monkeypatch.setattr(main, "stream_chat", spy)
    monkeypatch.setattr(settings, "screen_solver", "vision")
    kv.d.clear(); _set_tier("free")
    r = act(action="chat", source="screen_ocr", text="", instruction="answers only", image_b64=JPEG)
    assert r.status_code == 200
    assert seen["model"] == settings.vision_model  # the model looks at the image itself
    parts = seen["messages"][-1]["content"]
    assert any(p["type"] == "image_url" for p in parts) and "answers only" in parts[0]["text"]
    assert "PDF" in parts[0]["text"]  # told to write the content instead of refusing a file request
    assert seen["max"] == max(settings.max_output_tokens, settings.max_image_chat_tokens)
    assert seen["max"] > 800  # a worked solution is not cut off at the old cap
    # charged as a visual analysis, like the other screenshot actions
    me = client.get("/me").json()["remaining"]
    assert me["visual_day"]["used"] == 1


def test_screenshot_chat_without_a_question_and_plain_chat_still_work():
    assert act(action="chat", source="screen_ocr", text="", instruction="", image_b64=JPEG).status_code == 200
    assert act(action="chat", source="typed", text="", instruction="hi").status_code == 200
    # a bad image is still refused for chat
    assert act(action="chat", source="screen_ocr", text="", instruction="x", image_b64="@@").status_code == 400
    # text actions still reject screenshots
    assert act(action="explain", image_b64=JPEG).status_code == 400



# ---------- tier names: Go / Lite / Max / Pro ----------

def test_four_paid_tiers_grow_and_are_named():
    from app.limits import PLANS, TIERS, TIER_NAMES
    order = ["free", "go", "lite", "max", "pro"]
    assert [TIER_NAMES[t] for t in order] == ["Free", "Go", "Lite", "Max", "Pro"]
    for key in ("text", "tokens_day"):
        vals = [TIERS[t][key] for t in order]
        assert vals == sorted(vals) and len(set(vals)) == 5, key  # each step up gives more
    assert {k: (v["tier"], v["kes"], v["days"]) for k, v in PLANS.items()} == {
        "go_daily": ("go", 20, 1), "lite_weekly": ("lite", 99, 7), "max_monthly": ("max", 299, 30), "pro_monthly": ("pro", 799, 30)}
    body = client.get("/plans").json()
    assert [p["name"] for p in body["plans"]] == ["Go", "Lite", "Max", "Pro"]
    assert body["tier_names"]["max"] == "Max"


def test_names_before_the_rename_still_work(monkeypatch):
    # a member saved as "student" before the rename keeps a paid plan (as Lite) instead of dropping to free
    db._mem_profiles[UID] = {"tier": "student", "tier_expires_at": db.datetime.now(db.timezone.utc) + db.timedelta(days=1)}
    db._pcache.clear()
    me = client.get("/me").json()
    assert me["tier"] == "lite" and me["tier_name"] == "Lite"
    # a payment started under the old plan id is still verified and granted under the new one
    db._mem_profiles.pop(UID, None); db._pcache.clear()

    async def verified(ref):
        return {"status": "success", "currency": "KES", "amount": 9900,
                "metadata": {"user_id": UID, "plan": "student_weekly"}}

    monkeypatch.setattr(payments, "verify_transaction", verified)
    assert post_webhook("old1").status_code == 200
    assert client.get("/me").json()["tier"] == "lite"
    assert client.get("/payments/history").json()["payments"][0]["label"] == "Lite, 1 week"
    # the old plan id is no longer offered for NEW checkouts
    assert client.post("/payments/checkout", json={"plan": "student_weekly"}).status_code == 400


# ---------- one active subscription: renew, upgrade, scheduled downgrade, refunds ----------

def buy(plan, ref=None):
    import asyncio
    import uuid
    from app.limits import PLANS
    ref = ref or uuid.uuid4().hex
    action = asyncio.run(db.process_successful_payment(ref, UID, plan, PLANS[plan]["kes"]))
    db._pcache.clear()
    buy.last_ref = ref
    return action


def days_left(iso):
    return (db._ts(iso) - db.datetime.now(db.timezone.utc)).total_seconds() / 86400


def move_into_the_past(days):
    """Let `days` go by for the stored subscription."""
    row = db._mem_profiles[UID]
    row["tier_expires_at"] = row["tier_expires_at"] - db.timedelta(days=days)
    db._pcache.clear()


def refund_webhook(ref):
    body = json.dumps({"event": "refund.processed", "data": {"transaction_reference": ref}}).encode()
    return client.post("/payments/webhook", content=body, headers={"x-paystack-signature": sign(body)})


def checkout(plan):
    return client.post("/payments/checkout", json={"plan": plan})


@pytest.fixture
def paystack(monkeypatch):
    """Paystack answers every initialize call, so checkout rules can be tested without the network."""
    class R:
        status_code = 200

        def json(self):
            return {"status": True, "data": {"authorization_url": "https://pay.example/x"}}

    async def post(url, json=None, headers=None):
        return R()

    class C:
        pass

    c = C()
    c.post = post
    monkeypatch.setattr(payments, "client", lambda: c)


def test_buying_the_same_plan_twice_does_not_double_the_quota(monkeypatch):
    monkeypatch.setitem(TIERS["pro"], "text", 3)
    assert buy("pro_monthly") == "start"
    assert buy("pro_monthly") == "extend"                  # if it gets through (a race), it only runs longer
    p = client.get("/profile").json()
    assert p["tier"] == "pro" and p["plan"] == "pro_monthly" and p["scheduled"] is None
    assert 59.9 < days_left(p["expires_at"]) <= 60
    codes = [act().status_code for _ in range(4)]
    assert codes == [200, 200, 200, 429]                   # 3 a day, not 6


def test_pro_then_max_is_an_upgrade_and_replaces_the_old_plan():
    buy("max_monthly")
    assert buy("pro_monthly") == "upgrade"
    p = client.get("/profile").json()
    assert p["tier"] == "pro" and p["scheduled"] is None and p["queued"] == []
    assert 40.9 < days_left(p["expires_at"]) <= 41.3       # 30 days of Pro + 11.2 days of credit for the unused Max
    assert client.get("/me").json()["limits"] == TIERS["pro"]   # Pro's allowance only, never Max + Pro


def test_lower_plan_waits_for_the_end_of_the_current_one():
    buy("pro_monthly")
    assert buy("max_monthly") == "schedule"
    p = client.get("/profile").json()
    assert p["tier"] == "pro" and 29.9 < days_left(p["expires_at"]) <= 30
    assert p["scheduled"]["plan"] == "max_monthly" and p["scheduled"]["tier_name"] == "Max"
    assert 29.9 < days_left(p["scheduled"]["starts_at"]) <= 30
    assert p["queued"] == [{"tier": "max", "days": 30}]    # old field, kept for older desktop builds
    move_into_the_past(31)                                 # Pro is over
    p = client.get("/profile").json()
    assert p["tier"] == "max" and p["scheduled"] is None and 28.9 < days_left(p["expires_at"]) <= 29
    move_into_the_past(30)                                 # and so is Max
    assert client.get("/profile").json()["tier"] == "free"


def test_scheduled_plan_that_ended_while_nobody_looked_is_still_right():
    buy("lite_weekly"); buy("go_daily")                    # Lite, then Go waits behind it
    move_into_the_past(7.5)                                # Lite over, Go (1 day) running for half a day
    p = client.get("/profile").json()
    assert p["tier"] == "go" and 0.4 < days_left(p["expires_at"]) < 0.6
    move_into_the_past(1)
    assert client.get("/profile").json()["tier"] == "free"


def test_upgrade_keeps_the_scheduled_downgrade():
    buy("lite_weekly"); buy("go_daily")
    assert buy("max_monthly") == "upgrade"
    p = client.get("/profile").json()
    assert p["tier"] == "max" and p["scheduled"]["plan"] == "go_daily"


def test_expired_quota_is_not_carried_over_to_a_new_plan(monkeypatch):
    monkeypatch.setitem(TIERS["go"], "text", 2)
    buy("go_daily")
    act()                                                  # one of two used today
    move_into_the_past(2)                                  # the plan ends
    assert client.get("/me").json()["tier"] == "free"
    buy("go_daily")                                        # buying again does not reset today's counter
    assert [act().status_code for _ in range(3)] == [200, 429, 429]  # 1 already used today, so 1 of the 2 is left


def test_payment_that_cannot_be_applied_is_kept_for_a_refund_and_changes_nothing():
    buy("pro_monthly"); buy("max_monthly")
    before = client.get("/profile").json()
    assert buy("lite_weekly") == "unapplied"
    after = client.get("/profile").json()
    assert (after["tier"], after["expires_at"], after["scheduled"]) == (before["tier"], before["expires_at"], before["scheduled"])
    assert buy.last_ref in [p["reference"] for p in client.get("/payments/history").json()["payments"]]


def test_retried_webhook_does_not_apply_twice():
    assert buy("pro_monthly") == "start"
    assert buy("pro_monthly", ref=buy.last_ref) is None    # same reference: nothing happens
    assert 29.9 < days_left(client.get("/profile").json()["expires_at"]) <= 30


def test_every_change_is_logged():
    buy("pro_monthly"); buy("max_monthly"); buy("pro_monthly")
    assert [e["event"] for e in db._mem_events] == ["start", "schedule", "extend"]


def test_old_member_without_plan_columns_is_read_from_their_tier():
    db._mem_profiles[UID] = {"tier": "max", "tier_expires_at": db.datetime.now(db.timezone.utc) + db.timedelta(days=10)}
    p = client.get("/profile").json()
    assert p["tier"] == "max" and p["plan"] == "max_monthly"
    assert buy("pro_monthly") == "upgrade"


# ---- checkout rules (before any money is taken) ----

def test_checkout_refuses_the_plan_you_already_have(paystack):
    buy("pro_monthly")
    r = checkout("pro_monthly")
    assert r.status_code == 409
    d = r.json()["detail"]
    assert d["code"] == "already_active" and d["renew_after"] < d["expires_at"]


def test_checkout_allows_an_early_renewal_near_the_end(paystack):
    buy("pro_monthly")
    move_into_the_past(28)                                 # 2 days left: inside the 3 day window
    r = checkout("pro_monthly")
    assert r.status_code == 200 and r.json()["action"] == "extend"
    assert r.json()["authorization_url"].startswith("https://")


def test_checkout_renewal_window_is_a_third_of_a_short_plan(paystack):
    buy("lite_weekly")
    assert checkout("lite_weekly").status_code == 409      # 7 days left
    move_into_the_past(5)                                  # 2 days left: window is 7/3 = 2.33 days
    assert checkout("lite_weekly").status_code == 200


def test_checkout_tells_an_upgrade_how_much_credit_it_gets(paystack):
    buy("max_monthly")
    r = checkout("pro_monthly")
    assert r.status_code == 200
    j = r.json()
    assert j["action"] == "upgrade" and 11.1 < j["credit_days"] < 11.3 and 41 < days_left(j["new_expires_at"]) < 41.5


def test_checkout_for_a_lower_plan_is_a_scheduled_downgrade(paystack):
    buy("pro_monthly")
    r = checkout("max_monthly")
    assert r.status_code == 200 and r.json()["action"] == "schedule"
    assert 29.9 < days_left(r.json()["starts_at"]) <= 30


def test_checkout_refuses_a_second_scheduled_plan(paystack):
    buy("pro_monthly"); buy("max_monthly")
    r = checkout("lite_weekly")
    assert r.status_code == 409 and r.json()["detail"]["code"] == "already_scheduled"
    assert r.json()["detail"]["scheduled_plan"] == "max_monthly"


def test_checkout_for_a_free_account_just_starts(paystack):
    assert checkout("max_monthly").json()["action"] == "start"
    buy("go_daily"); move_into_the_past(2)                 # a plan that ended is the same as none
    assert checkout("go_daily").json()["action"] == "start"


def test_quote_previews_without_paying(paystack):
    buy("pro_monthly")
    assert client.get("/payments/quote", params={"plan": "max_monthly"}).json()["action"] == "schedule"
    assert client.get("/payments/quote", params={"plan": "pro_monthly"}).status_code == 409
    assert client.get("/payments/quote", params={"plan": "nope"}).status_code == 400


# ---- refunds ----

def test_refunding_a_scheduled_plan_cancels_it_and_leaves_the_running_one():
    buy("pro_monthly"); ref = (buy("max_monthly"), buy.last_ref)[1]
    assert refund_webhook(ref).status_code == 200
    p = client.get("/profile").json()
    assert p["tier"] == "pro" and p["scheduled"] is None and 29.9 < days_left(p["expires_at"]) <= 30
    h = client.get("/payments/history").json()["payments"]
    assert [x["refunded_at"] is not None for x in h if x["reference"] == ref] == [True]
    assert refund_webhook(ref).status_code == 200          # the same notice again changes nothing
    assert client.get("/profile").json()["tier"] == "pro"


def test_refunding_the_plan_ends_it_and_hands_over_to_the_scheduled_one():
    ref = (buy("pro_monthly"), buy.last_ref)[1]
    buy("lite_weekly")
    refund_webhook(ref)
    p = client.get("/profile").json()
    assert p["tier"] == "lite" and p["scheduled"] is None and 6.9 < days_left(p["expires_at"]) <= 7


def test_refunding_an_extension_takes_back_only_that_time():
    buy("pro_monthly"); ref = (buy("pro_monthly"), buy.last_ref)[1]
    refund_webhook(ref)
    p = client.get("/profile").json()
    assert p["tier"] == "pro" and 29.9 < days_left(p["expires_at"]) <= 30


def test_refunding_the_only_plan_returns_to_free():
    ref = (buy("max_monthly"), buy.last_ref)[1]
    refund_webhook(ref)
    assert client.get("/profile").json()["tier"] == "free"
    assert [e["event"] for e in db._mem_events] == ["start", "revoke"]


def test_refund_notice_with_bad_signature_is_refused():
    body = json.dumps({"event": "refund.processed", "data": {"transaction_reference": "x"}}).encode()
    assert client.post("/payments/webhook", content=body, headers={"x-paystack-signature": "bad"}).status_code == 401


def test_failed_or_unverified_payment_grants_nothing(monkeypatch):
    async def failed(ref):
        return {"status": "failed", "currency": "KES", "amount": 79900, "metadata": {"user_id": UID, "plan": "pro_monthly"}}

    monkeypatch.setattr(payments, "verify_transaction", failed)
    assert post_webhook("bad1").status_code == 200
    assert client.get("/profile").json()["tier"] == "free"
    assert db._mem_payment_rows == []                      # not even recorded as a purchase


def test_prompts_cover_doubt_missing_question_and_bare_answer_requests():
    from app.actions import SCREEN_CHAT, SYSTEM
    assert "are you sure" in SYSTEM and "never guess an answer to a question you were not shown" in SYSTEM
    assert "only asks for 'the answer'" in SYSTEM
    assert "numbered by question" in SCREEN_CHAT



# ---- hidden screenshot transcript ----
from app.screenblock import ScreenFilter  # noqa: E402


def _run(chunks):
    f, shown = ScreenFilter(), ""
    for c in chunks:
        shown += f.feed(c)
    shown += f.finish()
    return shown, f.text


def test_screen_filter_hides_the_transcript_and_keeps_it():
    shown, text = _run(["<<SCREEN>>Question 6\nHow do you encode \"<&Comp.>\u2122\"?\nA. x\nB. y<<END>>\nThe answer is B."])
    assert shown == "The answer is B." and text.startswith("Question 6") and 'A. x' in text and "\u2122" in text


def test_screen_filter_handles_markers_split_across_chunks():
    pieces = list("<<SCREEN>>Q6 text<<END>>Answer: B")
    shown, text = _run(pieces)
    assert shown == "Answer: B" and text == "Q6 text"
    shown, text = _run(["  <<SCR", "EEN>>line one\nline two<<EN", "D>>  \n\nDone."])
    assert shown == "Done." and text == "line one\nline two"


def test_screen_filter_passes_everything_when_the_model_ignores_the_format():
    shown, text = _run(["It is B", " because ..."])
    assert shown == "It is B because ..." and text is None
    shown, text = _run(["<", "p>hello</p>"])  # starts like a marker but is not one
    assert shown == "<p>hello</p>" and text is None


def test_screen_filter_never_loses_text_when_the_block_is_not_closed():
    shown, text = _run(["<<SCREEN>>", "Question 6 ... and then the model just stops"])
    assert "Question 6" in shown and text is None
    shown, text = _run(["<<SCREEN>>" + "x" * 5000])  # too long to be a transcript
    assert shown == "x" * 5000 and text is None


def test_visual_chat_sends_the_transcript_to_the_app_and_not_into_the_answer(fresh, monkeypatch):
    monkeypatch.setattr(settings, "screen_solver", "vision")  # this is about the one-call path: the model reads and answers
    async def scripted(model, messages, max_tokens=None, usage=None):
        for part in ("<<SCREEN>>Question 6 How do you encode ", "the string?\nA. one\nB. two<<END>>", "\nB is correct."):
            yield part

    monkeypatch.setattr(main, "stream_chat", scripted)
    ev = events(act(action="chat", source="screen_visual", text="", instruction="just give the answer", image_b64=JPEG))
    shown = "".join(e.get("t", "") for e in ev if e["type"] == "delta")
    assert shown == "B is correct."
    st = [e for e in ev if e["type"] == "screen_text"]
    assert len(st) == 1 and st[0]["text"].startswith("Question 6") and "B. two" in st[0]["text"]
    assert ev[-1]["type"] == "done" and ev.index(st[0]) < len(ev) - 1  # sent before done


def test_text_chat_never_emits_a_transcript(fresh, monkeypatch):
    async def scripted(model, messages, max_tokens=None, usage=None):
        yield "<<SCREEN>>not a transcript<<END>>shown as is"

    monkeypatch.setattr(main, "stream_chat", scripted)
    ev = events(act(action="chat", text="Question 1 ...", instruction="answer"))
    assert not [e for e in ev if e["type"] == "screen_text"]
    assert "".join(e.get("t", "") for e in ev if e["type"] == "delta") == "<<SCREEN>>not a transcript<<END>>shown as is"


def test_prompts_tell_the_model_about_ocr_and_the_transcript(fresh):
    from app.actions import OCR_NOTE, SCREEN_TRANSCRIPT, build_messages
    from app.main import ActReq
    _, msgs = build_messages(ActReq(action="chat", source="screen_ocr", text="[E315 aed", instruction="answer"), "free")
    body = msgs[-1]["content"]
    assert OCR_NOTE in body and "You were given this text, not the image" in body and "[E315 aed" in body
    _, msgs = build_messages(ActReq(action="chat", source="selection", text="plain highlight", instruction="explain"), "free")
    assert OCR_NOTE not in msgs[-1]["content"]
    _, msgs = build_messages(ActReq(action="chat", source="screen_visual", text="", instruction="x", image_b64=JPEG, mime="image/jpeg"), "free")
    assert SCREEN_TRANSCRIPT in msgs[-1]["content"][0]["text"] and "<<SCREEN>>" in SCREEN_TRANSCRIPT


def test_ocr_answer_need_image_becomes_an_event_and_costs_nothing(monkeypatch):
    async def marker(model, messages, max_tokens=None, usage=None):
        for part in ("NEED", "_IMAGE"):
            yield part

    monkeypatch.setattr(main, "stream_chat", marker)
    ev = events(act(action="chat", source="screen_ocr", text="Question 6 How do you encode [E315 aed?", instruction="answer"))
    assert [e["type"] for e in ev] == ["need_image"]
    assert client.get("/me").json()["remaining"]["text_day"]["used"] == 0  # refunded


def test_ocr_answer_that_only_starts_like_the_marker_is_shown(monkeypatch):
    async def normal(model, messages, max_tokens=None, usage=None):
        for part in ("NEEDS ", "a ", "check"):
            yield part

    monkeypatch.setattr(main, "stream_chat", normal)
    ev = events(act(action="chat", source="screen_ocr", text="some clear text " * 5, instruction="answer"))
    assert "".join(e.get("t", "") for e in ev if e["type"] == "delta") == "NEEDS a check" and ev[-1]["type"] == "done"


def test_need_image_is_only_listened_for_on_ocr_text(monkeypatch):
    async def marker(model, messages, max_tokens=None, usage=None):
        yield "NEED_IMAGE"

    monkeypatch.setattr(main, "stream_chat", marker)
    ev = events(act(action="chat", source="typed", instruction="say it"))
    assert "".join(e.get("t", "") for e in ev if e["type"] == "delta") == "NEED_IMAGE"


def test_empty_provider_reply_is_retried_once(monkeypatch):
    calls = {"n": 0}

    async def flaky(model, messages, max_tokens=None, usage=None):
        calls["n"] += 1
        if calls["n"] == 1:
            return
        yield "second try"

    monkeypatch.setattr(main, "stream_chat", flaky)
    ev = events(act(action="chat", source="typed", instruction="hi"))
    assert calls["n"] == 2 and ev[-1]["type"] == "done"
    assert "".join(e.get("t", "") for e in ev if e["type"] == "delta") == "second try"


def test_two_empty_replies_still_end_in_an_error_and_a_refund(monkeypatch):
    async def nothing(model, messages, max_tokens=None, usage=None):
        return
        yield  # pragma: no cover

    monkeypatch.setattr(main, "stream_chat", nothing)
    assert events(act(action="chat", source="typed", instruction="hi"))[-1]["type"] == "error"
    assert client.get("/me").json()["remaining"]["text_day"]["used"] == 0


def test_answer_cut_off_at_the_cap_is_flagged(monkeypatch):
    async def cut(model, messages, max_tokens=None, usage=None):
        usage["finish_reason"] = "length"
        yield "half an answer"

    monkeypatch.setattr(main, "stream_chat", cut)
    assert events(act(action="chat", source="typed", instruction="hi"))[-1].get("truncated") is True
    async def whole(model, messages, max_tokens=None, usage=None):
        usage["finish_reason"] = "stop"
        yield "all of it"

    monkeypatch.setattr(main, "stream_chat", whole)
    assert "truncated" not in events(act(action="chat", source="typed", instruction="hello"))[-1]


LP = "HQ furniture Ltd. makes tables and chairs. M1 has 200 hours, M2 400. Table | Chair: M1 7 | 4, M2 5 | 5. Profit Ksh 50 and Ksh 30. Maximise profit."


def _two_stage_spy(monkeypatch, transcript=LP, answer="Answer: 0 tables, 50 chairs, Ksh 1,500.", fail_first=False):
    calls = []

    async def spy(model, messages, max_tokens=None, usage=None):
        calls.append({"model": model, "messages": messages, "max": max_tokens, "effort": llm.reasoning_override.get()})
        usage.update(prompt_tokens=100, completion_tokens=20, finish_reason="stop")
        if len(calls) == 1 and fail_first:
            raise RuntimeError("provider down")
        yield transcript if len(calls) == 1 and not fail_first else answer

    monkeypatch.setattr(main, "stream_chat", spy)
    return calls


def test_screenshot_question_is_read_by_vision_and_solved_by_the_text_model(monkeypatch):
    calls = _two_stage_spy(monkeypatch)
    ev = events(act(action="chat", source="screen_visual", text="", instruction="just give the answer", image_b64=JPEG))
    kinds = [e["type"] for e in ev]
    assert kinds[:3] == ["phase", "screen_text", "phase"] and kinds[-1] == "done"
    assert [e["phase"] for e in ev if e["type"] == "phase"] == ["reading", "solving"]
    assert next(e for e in ev if e["type"] == "screen_text")["text"] == LP
    assert "".join(e.get("t", "") for e in ev if e["type"] == "delta") == "Answer: 0 tables, 50 chairs, Ksh 1,500."
    read, solve = calls
    assert read["effort"] is None and solve["effort"] == settings.solve_reasoning_effort  # more thinking for the calculation than the global default
    assert read["model"] == settings.vision_model and any(p["type"] == "image_url" for p in read["messages"][-1]["content"])
    assert "Do NOT answer" in read["messages"][-1]["content"][0]["text"] and read["max"] == settings.max_transcript_tokens
    assert solve["model"] == settings.text_model_for("free")  # the reasoning model does the maths
    body = solve["messages"][-1]["content"]
    assert isinstance(body, str) and LP in body and "just give the answer" in body  # same shape a highlighted question has
    assert client.get("/me").json()["remaining"]["visual_day"]["used"] == 1  # one screenshot analysis, not two


def test_question_about_the_picture_itself_stays_with_the_vision_model(monkeypatch):
    calls = _two_stage_spy(monkeypatch, transcript="a bar chart", answer="Blue.")
    ev = events(act(action="chat", source="screen_visual", text="", instruction="what colour is the biggest bar in the chart?", image_b64=JPEG))
    assert len(calls) == 1 and calls[0]["model"] == settings.vision_model
    assert "phase" not in [e["type"] for e in ev]


def test_solver_setting_vision_keeps_the_one_call_path(monkeypatch):
    monkeypatch.setattr(settings, "screen_solver", "vision")
    calls = _two_stage_spy(monkeypatch, answer="direct")
    events(act(action="chat", source="screen_visual", text="", instruction="just give the answer", image_b64=JPEG))
    assert len(calls) == 1 and calls[0]["model"] == settings.vision_model


def test_if_reading_fails_the_vision_model_answers_directly(monkeypatch):
    calls = _two_stage_spy(monkeypatch, answer="direct answer", fail_first=True)
    ev = events(act(action="chat", source="screen_visual", text="", instruction="just give the answer", image_b64=JPEG))
    assert len(calls) == 2 and calls[1]["model"] == settings.vision_model
    assert "".join(e.get("t", "") for e in ev if e["type"] == "delta") == "direct answer" and ev[-1]["type"] == "done"


def test_if_the_transcript_is_empty_the_vision_model_answers_directly(monkeypatch):
    calls = _two_stage_spy(monkeypatch, transcript="  ", answer="direct answer")
    ev = events(act(action="chat", source="screen_visual", text="", instruction="just give the answer", image_b64=JPEG))
    assert len(calls) == 2 and calls[1]["model"] == settings.vision_model and ev[-1]["type"] == "done"


def test_system_prompt_asks_for_plain_text_maths():
    from app.actions import SYSTEM
    assert "never LaTeX" in SYSTEM and "Answer:" in SYSTEM


# ---- money safety: quoted amount, automatic refund, alerts ----

def _capture_paystack(monkeypatch):
    """Fake Paystack: remembers every POST so tests can look at the initialize body and the refund call."""
    sent = []

    class R:
        status_code = 200

        def __init__(self, ok=True):
            self.ok = ok

        def json(self):
            return {"status": self.ok, "data": {"authorization_url": "https://pay.example/x"}}

    class C:
        refund_ok = True

        async def post(self, url, json=None, headers=None):
            sent.append((url, json))
            return R(self.refund_ok if url.endswith("/refund") else True)

    c = C()
    monkeypatch.setattr(payments, "client", lambda: c)
    return sent, c


def test_price_change_after_checkout_does_not_strand_the_payment(monkeypatch):
    sent, _ = _capture_paystack(monkeypatch)
    r = checkout("pro_monthly")
    assert r.status_code == 200
    url, body = sent[0]
    assert body["amount"] == 79900 and body["metadata"]["amount_kes"] == 799 and body["metadata"]["quote_sig"]

    monkeypatch.setitem(payments.PLANS["pro_monthly"], "kes", 999)  # price raised while they were paying

    async def verified(ref):
        return {"status": "success", "currency": "KES", "amount": 79900, "metadata": body["metadata"]}

    monkeypatch.setattr(payments, "verify_transaction", verified)
    assert post_webhook(body["reference"]).status_code == 200
    assert client.get("/me").json()["tier"] == "pro"


def test_a_tampered_quote_grants_nothing_and_alerts(monkeypatch):
    sent, _ = _capture_paystack(monkeypatch)
    alerts = []

    async def fake_alert(msg):
        alerts.append(msg)

    monkeypatch.setattr(payments, "alert", fake_alert)

    async def forged(ref):  # someone paid 1 KES with metadata claiming the plan costs 1 KES
        return {"status": "success", "currency": "KES", "amount": 100,
                "metadata": {"user_id": UID, "plan": "pro_monthly", "amount_kes": 1, "quote_sig": "forged"}}

    monkeypatch.setattr(payments, "verify_transaction", forged)
    assert post_webhook("forged1").status_code == 200
    assert client.get("/me").json()["tier"] == "free" and len(alerts) == 1


def test_wrong_amount_alerts_instead_of_only_logging(monkeypatch):
    alerts = []

    async def fake_alert(msg):
        alerts.append(msg)

    async def cheap(ref):
        return {"status": "success", "currency": "KES", "amount": 100,
                "metadata": {"user_id": UID, "plan": "pro_monthly"}}

    monkeypatch.setattr(payments, "alert", fake_alert)
    monkeypatch.setattr(payments, "verify_transaction", cheap)
    post_webhook("cheap1")
    assert client.get("/me").json()["tier"] == "free" and len(alerts) == 1


def _raced_payment(monkeypatch):
    buy("pro_monthly"); buy("max_monthly")                  # the one waiting slot is now taken

    async def verified(ref):
        return {"status": "success", "currency": "KES", "amount": payments.PLANS["lite_weekly"]["kes"] * 100,
                "metadata": {"user_id": UID, "plan": "lite_weekly"}}

    monkeypatch.setattr(payments, "verify_transaction", verified)


def test_payment_that_cannot_be_applied_is_refunded_automatically(monkeypatch):
    sent, _ = _capture_paystack(monkeypatch)
    alerts = []

    async def fake_alert(msg):
        alerts.append(msg)

    monkeypatch.setattr(payments, "alert", fake_alert)
    _raced_payment(monkeypatch)
    before = client.get("/profile").json()
    assert post_webhook("raced1").status_code == 200
    assert [(u.split("/")[-1], b["transaction"]) for u, b in sent] == [("refund", "raced1")]
    assert client.get("/profile").json()["expires_at"] == before["expires_at"]
    assert len(alerts) == 1 and "Refunded automatically" in alerts[0]


def test_failed_refund_alerts_a_human_and_never_breaks_the_webhook(monkeypatch):
    sent, c = _capture_paystack(monkeypatch)
    c.refund_ok = False
    alerts = []

    async def fake_alert(msg):
        alerts.append(msg)

    monkeypatch.setattr(payments, "alert", fake_alert)
    _raced_payment(monkeypatch)
    assert post_webhook("raced2").status_code == 200
    assert len(alerts) == 1 and "NOT refunded" in alerts[0] and "raced2" in alerts[0]
    assert post_webhook("raced2").status_code == 200        # Paystack retries: no second refund attempt, no crash
    assert len([u for u, _ in sent if u.endswith("/refund")]) == 1


def test_auto_refund_can_be_switched_off(monkeypatch):
    sent, _ = _capture_paystack(monkeypatch)
    alerts = []

    async def fake_alert(msg):
        alerts.append(msg)

    monkeypatch.setattr(payments, "alert", fake_alert)
    monkeypatch.setattr(settings, "auto_refund_unapplied", False)
    _raced_payment(monkeypatch)
    post_webhook("raced3")
    assert not sent and "NOT refunded" in alerts[0]


# ---- changing a price: retire the plan, add a new one ----

@pytest.fixture
def repriced(monkeypatch):
    """Max has been repriced: max_monthly (299) is retired and max_v2 (399) is the one on sale."""
    from app import limits
    monkeypatch.setitem(limits.PLANS, "max_v2", {"tier": "max", "kes": 399, "days": 30, "label": "Max, 1 month"})
    monkeypatch.setattr(limits, "OFFERED", {k: v for k, v in limits.PLANS.items() if k != "max_monthly"})
    monkeypatch.setattr(limits, "PLAN_OF_TIER", {v["tier"]: k for k, v in limits.OFFERED.items()})
    for mod in (main, payments):
        monkeypatch.setattr(mod, "OFFERED", limits.OFFERED, raising=False)


def test_only_the_new_plan_is_on_sale(repriced, paystack):
    ids = [p["id"] for p in client.get("/plans").json()["plans"]]
    assert "max_v2" in ids and "max_monthly" not in ids
    assert checkout("max_monthly").status_code == 400
    assert checkout("max_v2").status_code == 200


def test_upgrade_credit_keeps_the_price_the_old_plan_was_bought_at(repriced):
    buy("max_monthly")                      # bought at 299, before the repricing
    move_into_the_past(15)                  # 15 days left on it
    assert buy("pro_monthly") == "upgrade"
    # 15 days of a 299 plan are worth 5.6 days of Pro (799). Valued at the new Max price (399) it would be 7.5.
    assert 30 + 5.4 < days_left(client.get("/profile").json()["expires_at"]) < 30 + 5.8


def test_a_renewal_moves_onto_the_new_plan_and_can_be_refunded(repriced):
    buy("max_monthly")
    move_into_the_past(28)                  # inside the early-renewal window
    assert buy("max_v2") == "extend"
    assert client.get("/profile").json()["plan"] == "max_v2"
    assert days_left(client.get("/profile").json()["expires_at"]) > 31
    refund_webhook(buy.last_ref)            # the renewal is refunded: its 30 days go back
    assert days_left(client.get("/profile").json()["expires_at"]) < 3


def test_a_payment_started_before_the_repricing_still_lands_at_its_old_price(repriced):
    assert buy("max_monthly") == "start"    # in flight when the plan was retired: still grants the old plan
    assert client.get("/profile").json()["plan"] == "max_monthly"


def test_plan_tables_agree():
    """limits.py and the SQL plan list (schema.sql and the newest migration that sets it) describe the same plans."""
    import re
    from pathlib import Path

    from app.limits import OFFERED, PLAN_OF_TIER, PLANS, TIER_RANK
    root = Path(__file__).resolve().parent.parent
    migrations = sorted(f for f in (root / "migrations").glob("*.sql") if "function public.plan_info" in f.read_text())
    row = re.compile(r"\('(\w+)', '(\w+)', (\d+), (\d+), (\d+)\)")
    for f in [root / "schema.sql", *migrations[-1:]]:
        text = f.read_text(encoding="utf-8")
        body = text[text.index("function public.plan_info"):text.index("$fn$;", text.index("as $fn$"))]
        sql = {k: (tier, int(d), int(kes), int(rank)) for k, tier, d, kes, rank in row.findall(body)}
        assert sql == {k: (p["tier"], p["days"], p["kes"], TIER_RANK[p["tier"]]) for k, p in PLANS.items()}, f.name
        tier_of = text[text.index("function public.plan_of_tier"):text.index("$fn$;", text.index("as $fn$", text.index("function public.plan_of_tier")))]
        assert dict(re.findall(r"when '(\w+)' then '(\w+)'", tier_of)) == PLAN_OF_TIER, f.name
    assert sorted(p["tier"] for p in OFFERED.values()) == sorted(set(p["tier"] for p in PLANS.values()))  # one on sale per tier


def test_solve_text_model_env_picks_the_model_that_answers_screenshots(monkeypatch):
    monkeypatch.setattr(settings, "solve_text_model", "other/solver")
    calls = _two_stage_spy(monkeypatch)
    events(act(action="chat", source="screen_visual", text="", instruction="just give the answer", image_b64=JPEG))
    assert calls[0]["model"] == settings.vision_model and calls[1]["model"] == "other/solver"
    assert "other/solver" in settings.all_text_models  # so it gets the same reasoning setting as the others
    assert calls[1]["effort"] == settings.solve_reasoning_effort
    monkeypatch.setattr(settings, "solve_text_model", "")
    calls2 = _two_stage_spy(monkeypatch)
    events(act(action="chat", source="screen_visual", text="", instruction="just give the answer again", image_b64=JPEG))
    assert calls2[1]["model"] == settings.text_model_for("free")  # empty = the plan's normal text model


def test_assistant_talks_like_a_person_and_the_owner_can_give_it_a_role(monkeypatch):
    from app.actions import SYSTEM, system_prompt
    assert "No greetings" not in SYSTEM and "emoji" in SYSTEM and "contractions" in SYSTEM
    monkeypatch.setattr(settings, "persona", "You are the support assistant for Acme Ltd.")
    seen = []

    async def spy(model, messages, max_tokens=None, usage=None):
        seen.append(messages[0]["content"]); usage.update(prompt_tokens=5, completion_tokens=5, finish_reason="stop")
        yield "hi there"

    monkeypatch.setattr(main, "stream_chat", spy)
    events(act(action="chat", source="typed", instruction="hello"))
    assert seen[0].endswith("You are the support assistant for Acme Ltd.") and seen[0] == system_prompt()
    seen.clear()
    _two_stage_spy_calls = _two_stage_spy(monkeypatch)
    events(act(action="chat", source="screen_visual", text="", instruction="just give the answer", image_b64=JPEG))
    assert "Acme" not in _two_stage_spy_calls[0]["messages"][0]["content"]  # the reading step gets no persona
    assert "Acme" in _two_stage_spy_calls[1]["messages"][0]["content"]


# ---------- v20.1: reading a screenshot does not think; Max on the large model ----------

def test_reading_a_screenshot_does_not_think_and_the_setting_is_cleared_after(monkeypatch):
    seen = []

    async def spy(model, messages, max_tokens=None, usage=None):
        seen.append((model, llm.vision_reasoning_override.get()))
        usage.update(prompt_tokens=100, completion_tokens=20, finish_reason="stop")
        yield LP if len(seen) == 1 else "ok"

    monkeypatch.setattr(main, "stream_chat", spy)
    events(act(action="chat", source="screen_visual", text="", instruction="just give the answer", image_b64=JPEG))
    assert len(seen) == 2
    assert seen[0] == (settings.vision_model, "none")  # stage 1 only copies text: no hidden reasoning tokens
    assert seen[1][1] is None  # the solving stage (and any later vision answer) is back to the normal setting


def test_max_and_pro_answer_with_the_large_model_and_the_others_with_the_small_one(monkeypatch):
    monkeypatch.setattr(settings, "max_text_model", "")
    monkeypatch.setattr(settings, "pro_text_model", "openai/gpt-oss-120b")
    assert settings.text_model_for("max") == settings.text_model_for("pro") == "openai/gpt-oss-120b"
    assert settings.text_model_for("lite") == settings.text_model


def test_health_says_which_providers_answer_and_never_shows_a_key():
    h = client.get("/health").json()
    assert h["vision"]["model"] == settings.vision_model and "." in h["vision"]["host"] and "." in h["text_host"]
    assert "key" not in str(h).lower()


# ---------- v20.2: HIDE_LIMITS (plans described in words, usage shown as a word) ----------

def test_me_shows_no_numbers_when_limits_are_hidden(monkeypatch):
    monkeypatch.setattr(settings, "hide_limits", True)
    me = client.get("/me").json()
    assert me["limits"] == {} and me["remaining"] == {} and me["tokens"] is None and me["allowance"] == "plenty"
    assert me["tier"] == "free" and me["tier_name"] == "Free"  # everything else is unchanged


def test_answers_carry_a_word_not_counters_when_limits_are_hidden(monkeypatch):
    monkeypatch.setattr(settings, "hide_limits", True)
    done = events(act())[-1]
    assert done["type"] == "done" and done["remaining"] == {} and done["allowance"] == "plenty"
    rp = client.post("/v1/revision-pack", json={"kind": "flashcards", "items": [{"text": "a", "answer": "b"}]}).json()
    assert rp["remaining"] == {} and rp["allowance"] == "plenty"


def test_allowance_turns_low_then_out_and_the_refusal_names_no_cap(monkeypatch):
    monkeypatch.setattr(settings, "hide_limits", True)
    n = TIERS["free"]["text"]
    for _ in range(n - 1):
        assert act().status_code == 200
    assert client.get("/me").json()["allowance"] == "low"  # one action left: a word, never "1 of 15"
    assert act().status_code == 200
    assert client.get("/me").json()["allowance"] == "out"
    r = act()
    d = r.json()["detail"]
    assert r.status_code == 429 and d["code"] == "limit" and d["counter"] == "text" and d["period"] == "day" and "limit" not in d


def test_the_refusal_still_names_the_cap_when_limits_are_shown(monkeypatch):
    monkeypatch.setattr(settings, "hide_limits", False)
    for _ in range(TIERS["free"]["text"]):
        act()
    assert act().json()["detail"]["limit"] == TIERS["free"]["text"]


def test_plans_are_described_in_words_when_limits_are_hidden(monkeypatch):
    import re
    from app.plancopy import usage_multiple
    monkeypatch.setattr(settings, "hide_limits", True)
    body = client.get("/plans").json()
    assert "tiers" not in body and body["free"]["name"] == "Free" and body["free"]["kes"] == 0 and body["fine_print"]
    assert [p["tier"] for p in body["plans"]] == ["go", "lite", "max", "pro"]
    for p in body["plans"]:
        assert p["tagline"] and p["features"] and p["includes"].startswith("Everything in") and p["per"] in ("day", "week", "month")
        numbers = set(re.findall(r"\d+", " ".join(p["features"])))
        assert numbers <= {str(usage_multiple(p["tier"]))}  # the only number is the "About Nx Free" multiple, never a cap
    assert not re.findall(r"\d+", " ".join(body["free"]["features"]))
    assert body["plans"][0]["includes"] == "Everything in Free, and:" and body["plans"][1]["includes"] == "Everything in Go, and:"


def test_the_multiple_is_never_more_generous_than_the_real_allowance():
    from app.plancopy import usage_multiple
    order = ["free", "go", "lite", "max", "pro"]
    mult = [usage_multiple(t) for t in order]
    assert mult[0] == 1 and mult == sorted(mult)
    for t in order[1:]:
        assert usage_multiple(t) <= TIERS[t]["text"] / TIERS["free"]["text"]
        assert usage_multiple(t) <= TIERS[t]["tokens_day"] / TIERS["free"]["tokens_day"]  # the token budget is the real cap


def test_the_larger_model_is_only_promised_where_it_is_really_used(monkeypatch):
    from app.plancopy import features
    monkeypatch.setattr(settings, "go_text_model", "")
    monkeypatch.setattr(settings, "lite_text_model", "")
    monkeypatch.setattr(settings, "max_text_model", "")
    monkeypatch.setattr(settings, "pro_text_model", "big-model")
    has = {t: any("more capable model" in f for f in features(t)) for t in ("go", "lite", "max", "pro")}
    assert has == {"go": False, "lite": False, "max": True, "pro": True}


def test_plans_keep_the_numbers_when_limits_are_shown(monkeypatch):
    monkeypatch.setattr(settings, "hide_limits", False)
    assert client.get("/plans").json()["tiers"]["free"]["text"] == TIERS["free"]["text"]
