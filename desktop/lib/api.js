// All network calls live in the main process: no CORS, and the token never reaches the page.
const store = require('./store');
let cfg = {};
const init = (c) => { cfg = c; };

async function authCall(route, body) {
  const r = await fetch(`${cfg.supabaseUrl}/auth/v1/${route}`, {
    method: 'POST',
    headers: { apikey: cfg.supabaseAnonKey, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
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
async function signIn(email, password) { const s = keep(await authCall('token?grant_type=password', { email, password })); return { email: s.email }; }
async function signUp(email, password) {
  const j = await authCall('signup', { email, password });
  if (j.access_token) { keep(j); return { email, loggedIn: true }; }
  return { email, loggedIn: false }; // email confirmation required
}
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
    if (r.status === 429) return { ok: false, limit: j.detail || {}, error: 'Limit reached.' };
    if (!r.ok) return { ok: false, error: (typeof j.detail === 'string' && j.detail) || `Server error (${r.status})` };
    return { ok: true, data: j };
  } catch { return { ok: false, error: "Can't reach Lysten. Check your connection." }; }
}
const getJson = (route) => request('GET', route);
const postJson = (route, body) => request('POST', route, body);

// Server-sent events over fetch; every event is passed to onEvent as a plain object.
async function stream(route, body, onEvent, signal) {
  let r;
  try { r = await fetch(cfg.apiUrl + route, { method: 'POST', headers: await headers(), body: JSON.stringify(body), signal }); }
  catch { if (signal && signal.aborted) return; onEvent({ type: 'error', message: "Can't reach Lysten. Check your connection." }); return; }
  if (r.status === 401) { onEvent({ type: 'auth' }); return; }
  if (r.status === 429) { const j = await r.json().catch(() => ({})); onEvent({ type: 'limit', ...(j.detail || {}) }); return; }
  if (!r.ok) {
    const j = await r.json().catch(() => ({}));
    onEvent({ type: 'error', message: (typeof j.detail === 'string' && j.detail) || `Server error (${r.status})` });
    return;
  }
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i); buf = buf.slice(i + 2);
        const line = block.split('\n').find((l) => l.startsWith('data: '));
        if (line) { try { onEvent(JSON.parse(line.slice(6))); } catch {} }
      }
    }
  } catch { if (signal && signal.aborted) return; onEvent({ type: 'error', message: 'The connection dropped. Try again.' }); }
}

module.exports = { init, signIn, signUp, signOut, authState, getJson, postJson, stream };
