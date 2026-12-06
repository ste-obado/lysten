import re

from fastapi.testclient import TestClient

from app import captcha, main
from app.config import settings

client = TestClient(main.app)


def test_dev_uses_cloudflare_test_key(monkeypatch):
    monkeypatch.setattr(settings, "env", "dev"); monkeypatch.setattr(settings, "turnstile_site_key", "")
    r = client.get("/captcha")
    assert r.status_code == 200 and captcha.TEST_SITE_KEY in r.text
    assert "challenges.cloudflare.com/turnstile/v0/api.js" in r.text
    assert r.headers["cache-control"] == "no-store"


def test_prod_without_a_key_refuses_instead_of_using_the_test_key(monkeypatch):
    monkeypatch.setattr(settings, "env", "prod"); monkeypatch.setattr(settings, "turnstile_site_key", "")
    r = client.get("/captcha")
    assert r.status_code == 503 and captcha.TEST_SITE_KEY not in r.text


def test_prod_prints_the_configured_key_and_locks_the_page_down(monkeypatch):
    monkeypatch.setattr(settings, "env", "prod"); monkeypatch.setattr(settings, "turnstile_site_key", "0x4AAAreal")
    r = client.get("/captcha")
    assert r.status_code == 200 and '"0x4AAAreal"' in r.text and captcha.TEST_SITE_KEY not in r.text
    csp = r.headers["content-security-policy"]
    nonce = re.search(r"'nonce-([^']+)'", csp).group(1)
    assert r.text.count(f'nonce="{nonce}"') == 2  # both scripts carry this request's nonce
    assert "frame-ancestors 'none'" in csp and "https://challenges.cloudflare.com" in csp


def test_a_key_cannot_break_out_of_the_script(monkeypatch):
    monkeypatch.setattr(settings, "env", "dev"); monkeypatch.setattr(settings, "turnstile_site_key", '</script><b>"x')
    r = client.get("/captcha")
    assert "</script><b>" not in r.text


def test_nonce_changes_every_request(monkeypatch):
    monkeypatch.setattr(settings, "env", "dev"); monkeypatch.setattr(settings, "turnstile_site_key", "")
    a, b = client.get("/captcha"), client.get("/captcha")
    assert a.headers["content-security-policy"] != b.headers["content-security-policy"]
