// Cloudflare Turnstile token for sign-up / sign-in / "send a code".
// Opens <apiUrl>/captcha in a small hidden window. The page tells us what happened through its window TITLE (see backend app/captcha.py):
//   LYSTEN_SHOW -> a visible challenge is needed, so we show the window   LYSTEN_TOKEN:<t> -> done   LYSTEN_ERR -> failed
// No preload and no IPC is given to that page: it can only change its own title.
const { BrowserWindow } = require('electron');

const TIMEOUT_MS = 60000;

function parseTitle(title) {
  const t = String(title || '');
  if (t === 'LYSTEN_SHOW') return { type: 'show' };
  if (t === 'LYSTEN_ERR') return { type: 'error' };
  if (t.startsWith('LYSTEN_TOKEN:') && t.length > 13) return { type: 'token', token: t.slice(13) };
  return null; // any other title (including the page's normal one) is ignored
}

// Only your own API address may be opened here: https, or http on this computer for testing.
function captchaUrl(apiUrl) {
  let u;
  try { u = new URL(String(apiUrl || '')); } catch { return null; }
  const local = u.hostname === '127.0.0.1' || u.hostname === 'localhost';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) return null;
  return `${u.origin}/captcha`;
}

function getToken(apiUrl, parent) {
  const url = captchaUrl(apiUrl);
  if (!url) return Promise.reject(new Error('Verification is not set up (check apiUrl in config.json).'));
  return new Promise((resolve, reject) => {
    let settled = false;
    const w = new BrowserWindow({
      width: 340, height: 190, show: false, resizable: false, minimizable: false, maximizable: false, autoHideMenuBar: true,
      title: 'Lysten: quick check', alwaysOnTop: true, parent: parent || undefined, modal: !!parent,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, partition: 'lysten-captcha' }, // not persisted
    });
    w.setMenu(null);
    const finish = (err, token) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!w.isDestroyed()) w.destroy();
      err ? reject(err) : resolve(token);
    };
    const timer = setTimeout(() => finish(new Error('The check took too long. Try again.')), TIMEOUT_MS);
    w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    w.webContents.on('will-navigate', (e) => e.preventDefault()); // the page stays where it is
    w.webContents.on('page-title-updated', (e, title) => {
      const m = parseTitle(title);
      if (!m) return;
      e.preventDefault();
      if (m.type === 'show') { if (!w.isDestroyed()) w.show(); }
      else if (m.type === 'token') finish(null, m.token);
      else finish(new Error('The check failed. Check your internet and try again.'));
    });
    w.on('closed', () => finish(new Error('Check cancelled.')));
    w.webContents.on('did-fail-load', () => finish(new Error('Could not reach the check page. Check your internet and try again.')));
    w.loadURL(url).catch(() => {});
  });
}

module.exports = { getToken, parseTitle, captchaUrl };
