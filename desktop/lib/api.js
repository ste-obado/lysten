// All network calls live in the main process: no CORS, and the token never reaches the page.
const store = require('./store');
let cfg = {};
const init = (c) => { cfg = c; };

// captchaToken: a one-time Cloudflare Turnstile token (lib/captcha.js). Supabase reads it from gotrue_meta_security and ignores it
// when Attack Protection is off, so the app can ship with this before the check is switched on.
async function authCall(route, body, captchaToken) {
  const r = await fetch(`${cfg.supabaseUrl}/auth/v1/${route}`, {
    method: 'POST',
    headers: { apikey: cfg.supabaseAnonKey, 'Content-Type': 'application/json' },
    body: JSON.stringify(captchaToken ? { ...body, gotrue_meta_security: { captcha_token: captchaToken } } : body),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.msg || j.error_description || j.message || 'Could not sign in.');
  return j;
}
function keep(j) {
  const s = {
    access_token: j.access_token, refresh_token: j.refresh_token,
    expires_at: j.expires_at || Math.floor(Date.now() / 1000) + (j.expires_in || 3600),
    email: (j.user && j.user.email) || (store.loadSession() || {}).email || '',
  };
  store.saveSession(s);
  return s;
}
async function signIn(email, password, captchaToken) {
  try { const s = keep(await authCall('token?grant_type=password', { email, password }, captchaToken)); return { email: s.email }; }
  catch (e) {
    if (/not confirmed/i.test(e.message)) { const err = new Error('Confirm your email to continue.'); err.unconfirmed = true; throw err; }
    throw e;
  }
}
async function signUp(email, password, captchaToken) {
  const j = await authCall('signup', { email, password }, captchaToken);
  if (j.access_token) { keep(j); return { email, loggedIn: true }; }
  // Supabase answers "success" for an address that already has an account, but sends no email.
  if (j.user && Array.isArray(j.user.identities) && j.user.identities.length === 0) {
    throw new Error('This email already has an account. Sign in instead.');
  }
  return { email, loggedIn: false }; // a 6-digit code was emailed
}

// ---- 6-digit email codes (confirm account, reset password). The user never leaves the app.
let recoverySession = null; // after a reset code: kept in memory only until the new password is saved
async function verifyCode(email, code, type) {
  let j;
  try { j = await authCall('verify', { type, email, token: code }); }
  catch (e) {
    if (/expired|invalid/i.test(e.message)) throw new Error('That code is wrong or has expired. Check it, or send a new one.');
    throw e;
  }
  if (type === 'recovery') { recoverySession = j; return { email, recovery: true }; }
  return { email: keep(j).email };
}
const sendCode = (email, type, captchaToken) => (type === 'recovery' ? authCall('recover', { email }, captchaToken) : authCall('resend', { type, email }, captchaToken));
async function setNewPassword(password) {
  if (!recoverySession) throw new Error('That reset expired. Start again with "Forgot password?".');
  const r = await fetch(`${cfg.supabaseUrl}/auth/v1/user`, {
    method: 'PUT',
    headers: { apikey: cfg.supabaseAnonKey, Authorization: `Bearer ${recoverySession.access_token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.msg || j.error_description || j.message || 'Could not save the new password.');
  const s = keep(recoverySession); // signed in only now, once the password is really changed
  recoverySession = null;
  return { email: s.email };
}
const cancelRecovery = () => { recoverySession = null; };
const signOut = () => store.clearSession();

async function token() {
  if (!cfg.requireLogin) return null;
  let s = store.loadSession();
  if (!s) return null;
  if (s.expires_at - 60 < Date.now() / 1000) {
    try { s = keep(await authCall('token?grant_type=refresh_token', { refresh_token: s.refresh_token })); }
    catch { store.clearSession(); return null; }
  }
  return s.access_token;
}
const authState = () => ({ requireLogin: !!cfg.requireLogin, loggedIn: !cfg.requireLogin || !!store.loadSession(),
  email: (store.loadSession() || {}).email || '' });

// The server answers {"detail": "text"}, {"detail": {"code", "message"}} or a list of validation errors.
const messageOf = (j, status) => {
  const d = j && j.detail;
  if (typeof d === 'string') return d;
  if (d && !Array.isArray(d) && typeof d.message === 'string') return d.message;
  return (Array.isArray(d) && d[0] && d[0].msg) || `Server error (${status})`;
};
const isLimit = (j) => !!(j && j.detail && j.detail.code === 'limit'); // a plan limit; 'rate', 'busy', 'abuse' are plain messages

async function headers() {
  const h = { 'Content-Type': 'application/json' };
  const t = await token();
  if (t) h.Authorization = `Bearer ${t}`;
  return h;
}
async function request(method, route, body) {
  try {
    const r = await fetch(cfg.apiUrl + route, { method, headers: await headers(), body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => ({}));
    if (r.status === 401) return { ok: false, auth: true, error: 'Sign in to continue.' };
    if (r.status === 429 && isLimit(j)) return { ok: false, limit: j.detail, error: 'Limit reached.' };
    if (!r.ok) return { ok: false, error: messageOf(j, r.status) };
    return { ok: true, data: j };
  } catch { return { ok: false, offline: true, error: "Can't reach Lysten. Check your connection." }; }
}
const getJson = (route) => request('GET', route);
const postJson = (route, body) => request('POST', route, body);
const patchJson = (route, body) => request('PATCH', route, body);

// Server-sent events over fetch; every event is passed to onEvent as a plain object.
async function stream(route, body, onEvent, signal) {
  let r;
  try { r = await fetch(cfg.apiUrl + route, { method: 'POST', headers: await headers(), body: JSON.stringify(body), signal }); }
  catch { if (signal && signal.aborted) return; onEvent({ type: 'error', message: "Can't reach Lysten. Check your connection." }); return; }
  if (r.status === 401) { onEvent({ type: 'auth' }); return; }
  if (!r.ok) {
    const j = await r.json().catch(() => ({}));
    if (r.status === 429 && isLimit(j)) { onEvent({ type: 'limit', ...j.detail }); return; }
    onEvent({ type: 'error', message: messageOf(j, r.status), kind: j && j.detail && j.detail.code });
    return;
  }
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let ended = false; // saw done / error / need_image: the answer reached a proper end
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i); buf = buf.slice(i + 2);
        const line = block.split('\n').find((l) => l.startsWith('data: '));
        if (line) { try { const ev = JSON.parse(line.slice(6)); if (ev.type === 'done' || ev.type === 'error' || ev.type === 'need_image') ended = true; onEvent(ev); } catch {} }
      }
    }
  } catch { if (signal && signal.aborted) return; onEvent({ type: 'error', message: 'The connection dropped. Try again.' }); return; }
  // The server closed cleanly without finishing (a restart mid-answer, a proxy cut). Without this the card would show "Thinking" forever.
  if (!ended && !(signal && signal.aborted)) onEvent({ type: 'error', message: 'The answer was interrupted. Try again.' });
}

module.exports = { init, signIn, signUp, verifyCode, sendCode, setNewPassword, cancelRecovery, signOut, authState, getJson, postJson, patchJson, stream };
