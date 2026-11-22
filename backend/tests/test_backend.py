import hashlib
import hmac
import json
import os

os.environ["AUTH_DISABLED"] = "true"

import pytest
from fastapi.testclient import TestClient

from app import db, main, payments
from app.config import settings
from app.limits import TIERS
from app.store import kv

client = TestClient(main.app)
UID = "dev-user"


@pytest.fixture(autouse=True)
def fresh(monkeypatch):
    kv.d.clear()
    db._mem_profiles.clear()
    db._mem_payments.clear()
    db._pcache.clear()
    calls = {"n": 0}

    async def fake_stream(model, messages):
        calls["n"] += 1
        calls["model"] = model
        for part in ("Hello ", "world"):
            yield part

    monkeypatch.setattr(main, "stream_chat", fake_stream)

    async def fake_complete(model, messages):
        return 'noise [{"q":"What is X?","a":"Y"},{"q":"Z?","a":"W"}] more'

    monkeypatch.setattr(main, "complete", fake_complete)
    settings.paystack_secret = "sk_test_secret"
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


def test_visual_limit_free_is_3_per_week(fresh):
    for _ in range(3):
        assert act(action="explain_chart", source="screen_visual", text="", image_b64="AAAA").status_code == 200
    assert fresh["model"] == settings.vision_model
    r = act(action="explain_chart", source="screen_visual", text="", image_b64="AAAA")
    assert r.status_code == 429 and r.json()["detail"]["counter"] == "visual"


def test_ocr_counts_text_and_shot_not_visual():
    act(source="screen_ocr")
    rem = events(act(source="screen_ocr"))[-1]["remaining"]
    assert rem["text_day"]["used"] == 2 and "visual_week" in rem and rem["visual_week"]["used"] == 0


def test_student_screenshot_cap_15_and_visual_5():
    db._mem_profiles[UID] = {"tier": "student", "tier_expires_at": db.datetime.now(db.timezone.utc) + db.timedelta(days=1)}
    for _ in range(5):
        assert act(action="copy_table", source="screen_visual", text="", image_b64="AAAA").status_code == 200
    assert act(action="copy_table", source="screen_visual", text="", image_b64="AAAA").status_code == 429
    for _ in range(10):  # 10 more screenshots via OCR -> 15 total
        assert act(source="screen_ocr").status_code == 200
    assert act(source="screen_ocr").status_code == 429


def test_failure_refunds(monkeypatch):
    async def boom(model, messages):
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
    assert act(action="explain", image_b64="AAAA").status_code == 400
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
                "metadata": {"user_id": UID, "plan": "student_monthly"}}

    monkeypatch.setattr(payments, "verify_transaction", verified)
    assert post_webhook("r1").status_code == 200
    first = client.get("/me").json()
    assert first["tier"] == "student" and first["limits"]["text"] == 100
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
    r = client.post("/dev/tier", json={"tier": "student", "days": 2}).json()
    assert r["tier"] == "student" and r["remaining"]["text_day"]["limit"] == 100
    act()
    assert client.get("/dev/state").json()["remaining"]["text_day"]["used"] == 1
    assert client.post("/dev/reset-usage").json()["remaining"]["text_day"]["used"] == 0
    assert client.post("/dev/tier", json={"tier": "free"}).json()["tier"] == "free"


def test_dev_simulate_payment_grants_and_extends(dev):
    first = client.post("/dev/simulate-payment", json={"plan": "student_weekly"}).json()
    assert first["tier"] == "student"
    second = client.post("/dev/simulate-payment", json={"plan": "student_weekly"}).json()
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
