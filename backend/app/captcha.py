"""The page the desktop app opens to get a Cloudflare Turnstile token (GET /captcha).

Why a page on your server: Turnstile only works on a real web address, and the app's own screens are local files.
How the token gets back: the app opens this page in a small window and watches the window TITLE. The page sets it to
  LYSTEN_SHOW        a visible challenge is needed (the app shows the window)
  LYSTEN_TOKEN:<t>   passed (the app takes the token, closes the window, and sends it to Supabase)
  LYSTEN_ERR         failed or timed out
Nothing is exposed to the page, and no preload script is used.

Supabase checks the token with the SECRET key you put in its Auth settings. This server never sees that key.
"""
import json
import secrets

from fastapi import APIRouter
from fastapi.responses import HTMLResponse

from .config import settings

router = APIRouter()

# Cloudflare's published test key: always passes. Never used in production.
TEST_SITE_KEY = "1x00000000000000000000AA"

PAGE = """<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Lysten check</title>
<style>
  body{font-family:system-ui,sans-serif;margin:0;padding:18px;text-align:center;color:#222;background:#fff}
  @media(prefers-color-scheme:dark){body{color:#eee;background:#14161a}}
  p{margin:0 0 12px;font-size:14px}
</style>
<body>
<p id="msg">Checking that you are human&hellip;</p>
<div id="w"></div>
<noscript><p>Turn on JavaScript to continue.</p></noscript>
<script nonce="__NONCE__">
  var KEY = __KEY__;
  function out(t) { document.title = t; }
  window.onloadTurnstile = function () {
    turnstile.render('#w', {
      sitekey: KEY,
      appearance: 'interaction-only',
      callback: function (t) { out('LYSTEN_TOKEN:' + t); },
      'before-interactive-callback': function () { out('LYSTEN_SHOW'); },
      'error-callback': function () { out('LYSTEN_ERR'); return true; },
      'timeout-callback': function () { out('LYSTEN_ERR'); },
      'unsupported-callback': function () { out('LYSTEN_ERR'); }
    });
  };
</script>
<script nonce="__NONCE__" src="https://challenges.cloudflare.com/turnstile/v0/api.js?onload=onloadTurnstile&render=explicit" async defer></script>
</body>
"""


def site_key() -> str:
    """The key to print, or "" when none may be used (production without TURNSTILE_SITE_KEY)."""
    if settings.turnstile_site_key:
        return settings.turnstile_site_key
    return "" if settings.env == "prod" else TEST_SITE_KEY


@router.get("/captcha", response_class=HTMLResponse)
async def captcha_page():
    key = site_key()
    if not key:
        return HTMLResponse("Verification is not set up on this server (TURNSTILE_SITE_KEY).", status_code=503,
                            headers={"Cache-Control": "no-store"})
    nonce = secrets.token_urlsafe(16)
    html = PAGE.replace("__NONCE__", nonce).replace("__KEY__", json.dumps(key).replace("<", "\\u003c"))
    return HTMLResponse(html, headers={
        "Cache-Control": "no-store",
        # Only this page's own two scripts and Cloudflare's widget may run; nobody may frame this page.
        "Content-Security-Policy": f"script-src 'nonce-{nonce}' https://challenges.cloudflare.com; "
                                   "frame-src https://challenges.cloudflare.com; frame-ancestors 'none'",
        "Referrer-Policy": "no-referrer",
    })
