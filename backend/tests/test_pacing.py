"""The waiting line in front of each model, the shared Free-plan pool, and what the app is told."""
import json

import pytest

# Imported first: it sets the environment (auth off, rate limits high) before the app reads its settings.
from test_backend import _set_tier, act, client, events, fresh  # noqa: F401  (the same helpers and autouse setup as the other API tests)
from app import main
from app.config import settings
from app.pacer import FREE, PAID, Pacer


class Clock:
    def __init__(self):
        self.t = 1000.0

    def __call__(self):
        return self.t


def _p(**kw):
    c = Clock()
    return Pacer(clock=c, **kw), c


def test_requests_go_straight_through_while_there_is_room():
    p, c = _p()
    for _ in range(3):
        assert p.try_acquire("m", 100, p.ticket(FREE), rpm=3, tpm=10_000) is None


def test_over_the_requests_per_minute_limit_waits_until_the_oldest_use_leaves_the_window():
    p, c = _p()
    for _ in range(2):
        assert p.try_acquire("m", 10, p.ticket(FREE), rpm=2, tpm=0) is None
        c.t += 10
    t = p.ticket(FREE)
    w = p.try_acquire("m", 10, t, rpm=2, tpm=0)
    assert w == pytest.approx(40, abs=0.01)  # the first use was 20 s ago, so it leaves in 40 s
    c.t += 40.1
    assert p.try_acquire("m", 10, t, rpm=2, tpm=0) is None


def test_tokens_per_minute_limit_counts_what_was_used_and_settle_corrects_the_estimate():
    p, c = _p()
    a = p.ticket(FREE)
    assert p.try_acquire("m", 6000, a, rpm=0, tpm=8000) is None
    b = p.ticket(FREE)
    assert p.try_acquire("m", 3000, b, rpm=0, tpm=8000) is not None  # 9000 > 8000: wait
    p.settle(a, 2000)  # it only used 2,000
    assert p.try_acquire("m", 3000, b, rpm=0, tpm=8000) is None


def test_a_request_bigger_than_the_whole_limit_still_gets_through_alone():
    p, c = _p()
    assert p.try_acquire("m", 50_000, p.ticket(FREE), rpm=0, tpm=8000) is None
    assert p.try_acquire("m", 100, p.ticket(FREE), rpm=0, tpm=8000) is not None


def test_paid_plans_go_before_free_ones_that_were_already_waiting():
    p, c = _p()
    assert p.try_acquire("m", 10, p.ticket(FREE), rpm=1, tpm=0) is None
    free_waiting, paid_waiting = p.ticket(FREE), p.ticket(PAID)
    assert p.try_acquire("m", 10, free_waiting, rpm=1, tpm=0) is not None
    assert p.try_acquire("m", 10, paid_waiting, rpm=1, tpm=0) is not None
    assert p.position(paid_waiting) == 1 and p.position(free_waiting) == 2
    c.t += 61
    assert p.try_acquire("m", 10, free_waiting, rpm=1, tpm=0) is not None  # room, but the paid user is ahead of you
    assert p.try_acquire("m", 10, paid_waiting, rpm=1, tpm=0) is None
    p.release(free_waiting)


def test_leaving_the_line_frees_the_place():
    p, c = _p()
    p.try_acquire("m", 10, p.ticket(FREE), rpm=1, tpm=0)
    t = p.ticket(FREE)
    p.try_acquire("m", 10, t, rpm=1, tpm=0)
    assert p.position(t) == 1
    p.release(t)
    assert p.position(t) == 0


# ---------- through the API ----------

@pytest.fixture
def clock(monkeypatch):
    """A fake clock that the line's own sleeping moves forward, so a minute-long wait takes no real time."""
    from app.pacer import PACER
    c = Clock()
    monkeypatch.setattr(PACER, "clock", c)
    async def fake_sleep(s):
        c.t += s
    monkeypatch.setattr(main.asyncio, "sleep", fake_sleep)
    return c


def test_second_request_waits_in_line_and_the_app_is_told(monkeypatch, clock):
    monkeypatch.setenv("PACE_LIMITS", json.dumps({"Groq": {"rpm": 1, "tpm": 0}}))
    monkeypatch.setattr(settings, "pace_max_wait", 120.0)  # the window is a minute: here the user is willing to wait it out
    first = events(act(action="explain", text="what is dns, please explain it to me"))
    assert [e["type"] for e in first][-1] == "done" and not any(e["type"] == "queued" for e in first)
    second = events(act(action="explain", text="and what is http, please explain it to me"))
    kinds = [e["type"] for e in second]
    assert "queued" in kinds and kinds[-1] == "done"
    q = next(e for e in second if e["type"] == "queued")
    assert q["wait"] >= 1 and q["position"] == 1
    assert {"type": "phase", "phase": "thinking"} in second  # the label changes from "in line" to working
    assert kinds.index("queued") < kinds.index("phase") < kinds.index("done")


def test_waiting_too_long_ends_in_a_busy_error_with_a_kind_the_app_can_act_on(monkeypatch, clock):
    monkeypatch.setenv("PACE_LIMITS", json.dumps({"Groq": {"rpm": 1, "tpm": 0}}))
    monkeypatch.setattr(settings, "pace_max_wait", 5.0)
    events(act(action="explain", text="what is dns, please explain it to me"))
    ev = events(act(action="explain", text="and what is http, please explain it to me"))
    assert ev[-1]["type"] == "error" and ev[-1]["kind"] == "rate"
    assert client.get("/me").json()["remaining"]["text_day"]["used"] == 1  # the one that waited for nothing is not counted


def test_a_model_with_no_limit_is_never_held(monkeypatch, clock):
    monkeypatch.setenv("PACE_LIMITS", json.dumps({"SomewhereElse": {"rpm": 1}}))
    for _ in range(3):
        assert not any(e["type"] == "queued" for e in events(act(action="explain", text="what is dns, please explain it")))


# ---------- shared Free-plan pool ----------

def test_free_users_share_one_daily_pool_and_paid_plans_are_not_touched(monkeypatch):
    monkeypatch.setattr(settings, "free_pool_daily_tokens", 3000)
    codes, last = [], None
    for i in range(12):
        last = act(action="explain", text=f"explain number {i}, what does it mean in simple words")
        codes.append(last.status_code)
        if last.status_code != 200:
            break
        events(last)
    assert codes[-1] == 429
    d = last.json()["detail"]
    assert d["code"] == "free_pool" and "midnight" in d["message"] and int(last.headers["retry-after"]) > 0
    _set_tier("go")
    assert act(action="explain", text="a paying member can still ask this").status_code == 200  # not affected by the free pool


def test_pool_defaults_to_40_percent_of_the_global_ceiling(monkeypatch):
    monkeypatch.setattr(settings, "free_pool_daily_tokens", 0)
    monkeypatch.setattr(settings, "global_daily_token_ceiling", 1_000_000)
    assert settings.free_pool_cap == 400_000
    monkeypatch.setattr(settings, "free_pool_daily_tokens", 123)
    assert settings.free_pool_cap == 123


def test_provider_errors_carry_their_kind_to_the_app(monkeypatch):
    from app.llm import LLMError

    async def boom(model, messages, max_tokens=None, usage=None):
        raise LLMError("provider says slow down", "rate", 429)
        yield  # pragma: no cover

    monkeypatch.setattr(main, "stream_chat", boom)
    ev = events(act(action="explain", text="explain this to me please"))
    assert ev[-1]["type"] == "error" and ev[-1]["kind"] == "rate"


def test_a_models_own_limit_wins_over_its_providers(monkeypatch, clock):
    monkeypatch.setenv("PACE_LIMITS", json.dumps({"Groq": {"rpm": 1}, settings.text_model: {"rpm": 50}}))
    for _ in range(3):
        assert not any(e["type"] == "queued" for e in events(act(action="explain", text="what is dns, please explain it to me")))
