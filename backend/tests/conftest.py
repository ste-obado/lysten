import pytest

from app.pacer import PACER


@pytest.fixture(autouse=True)
def _no_waiting_line_unless_a_test_asks_for_it(monkeypatch):
    """The waiting line (pacer.py) would slow every test that fires many requests. Tests that are about it switch it on."""
    monkeypatch.setenv("PACE_LIMITS", "{}")
    PACER._uses.clear(); PACER._waiting.clear()
    yield
