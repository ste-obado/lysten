const { app, BrowserWindow, globalShortcut, Tray, Menu, clipboard, screen, ipcMain, nativeImage,
  desktopCapturer, shell, dialog, nativeTheme } = require('electron');
const path = require('path');
const fs = require('fs');
const keys = require('./lib/keys');
const store = require('./lib/store');
const doc = require('./lib/doc');
const os = require('os');
const api = require('./lib/api');
const { legalUrl } = require('./lib/legal');
const captcha = require('./lib/captcha');

if (!app.requestSingleInstanceLock()) app.quit();

const DEFAULTS = {
  apiUrl: 'http://127.0.0.1:8000', supabaseUrl: '', supabaseAnonKey: '', requireLogin: true,
  hotkeyText: 'CommandOrControl+Shift+Space', hotkeyScreen: 'CommandOrControl+Shift+S',
  ocrLangs: 'eng', copyDelayMs: 160, devMode: false,
  captcha: false, // true = ask Cloudflare Turnstile (via <apiUrl>/captcha) before sign-up, sign-in and "send a code". Turn on only once Supabase Attack Protection is set up (see DEPLOY.md)
  siteUrl: 'https://lysten-6ul.pages.dev', // your website, e.g. https://lysten.example.com : where the Privacy Policy and Terms links in the app open
};
let cfg = DEFAULTS;
try { cfg = { ...DEFAULTS, ...JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8')) }; } catch {}
// Empty values in an older config should not silently disable the fallback shortcuts.
cfg.hotkeyText = cfg.hotkeyText || DEFAULTS.hotkeyText;
cfg.hotkeyScreen = cfg.hotkeyScreen || DEFAULTS.hotkeyScreen;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MAX_TEXT = 12000;

let win = null, panelWin = null, tray = null, overlay = null, overlayInfo = null;
const POPUP_W = 380;
let lastShot = null;          // nativeImage of the last screenshot region (for visual analysis)
// The newest screenshots stay in memory (RAM only, never written to disk), each under its own id, so a follow-up question can look at
// the same screenshot again, not only at the OCR text read from it. They are gone when Lysten closes, after 6 newer ones, or on "clear history".
const SHOT_KEEP = 6;
const shots = new Map();
function rememberShot(img) {
  const id = require('crypto').randomBytes(6).toString('hex');
  shots.set(id, img);
  while (shots.size > SHOT_KEEP) shots.delete(shots.keys().next().value);
  return id;
}
let pinned = false, suspendHide = 0, quitting = false;

// ---------- window: created once, hidden, so the hotkey only has to show it ----------
function createWindow() {
  win = new BrowserWindow({
    width: POPUP_W, height: 260, minWidth: 340, minHeight: 120, useContentSize: true, show: false, frame: false, alwaysOnTop: true, resizable: true,
    skipTaskbar: true, backgroundColor: nativeTheme.shouldUseDarkColors ? '#14161a' : '#f4f5f6',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
  });
  win.setMenuBarVisibility(false);
  // The React card (card/dist, built with `npm run card`).
  const cardPage = path.join(__dirname, 'card', 'dist', 'index.html');
  if (fs.existsSync(cardPage)) win.loadFile(cardPage);
  else dialog.showErrorBox('Lysten', 'The chat card has not been built yet. Run "npm run card" once, then start Lysten again.');
  win.on('blur', () => { if (!pinned && !suspendHide && !overlay) win.hide(); });
  win.on('close', (e) => { if (!quitting) { e.preventDefault(); win.hide(); } });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
}

// The page reports its content height; the popup window follows it (and stays on screen).
ipcMain.handle('open:external', async (_e, value) => {
  try {
    const url = new URL(String(value || ''));
    if (!['http:', 'https:'].includes(url.protocol)) return false;
    await shell.openExternal(url.toString());
    return true;
  } catch { return false; }
});

// Privacy Policy / Terms: opened from the website set in config.json (siteUrl). The page name is fixed here, so the
// windows can never ask for another address. Returns false when siteUrl is missing or not https (see lib/legal.js).
ipcMain.handle('legal:open', async (_e, page) => {
  const url = legalUrl(cfg.siteUrl, page);
  if (!url) return false;
  try { await shell.openExternal(url); return true; } catch { return false; }
});

// Two window modes, reported by the card:
//   compact: no conversation yet. The window follows the card's natural height (up to POPUP_MAX_H).
//   chat:    a conversation exists. The window opens to a fixed chat size ONCE and then stays put:
//            long answers scroll inside the card, the window never resizes with the text.
// Position is only touched to keep the window on screen; the user's own dragging is never overridden.
const POPUP_MAX_H = 540; // keep in step with `[data-mode="compact"] body { max-height }` in card/src/card.css
const CHAT_W = 380, CHAT_H = 580;
ipcMain.handle('resize', (_e, arg) => {
  if (!win || win.isDestroyed()) return;
  const req = typeof arg === 'number' ? { mode: 'compact', h: arg } : (arg || {});
  const b = win.getContentBounds();
  const wa = screen.getDisplayMatching(b).workArea;
  const maxH = Math.max(120, wa.height - 16);
  let width = POPUP_W, height;
  if (req.mode === 'chat') { width = CHAT_W; height = Math.min(CHAT_H, maxH); }
  else height = Math.max(120, Math.min(POPUP_MAX_H, maxH, Math.round(req.h || 0)));
  if (width === b.width && height === b.height) return;
  let x = b.x, y = b.y;
  if (x + width > wa.x + wa.width) x = Math.max(wa.x, wa.x + wa.width - width - 8);
  if (y + height > wa.y + wa.height) y = Math.max(wa.y, wa.y + wa.height - height - 8);
  win.setContentBounds({ x, y, width, height });
});

// The bigger window: history, custom actions, plans, dev tools.
function openPanel(tab) {
  if (!panelWin || panelWin.isDestroyed()) {
    panelWin = new BrowserWindow({
      width: 860, height: 600, minWidth: 720, minHeight: 500,
      title: 'Lysten', autoHideMenuBar: true,
      icon: path.join(__dirname, 'assets', 'icon.png'),
      backgroundColor: nativeTheme.shouldUseDarkColors ? '#111318' : '#f6f7f9',
      webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
    });
    panelWin.setMenuBarVisibility(false);
    panelWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    panelWin.webContents.on('will-navigate', (e) => e.preventDefault());
    panelWin.on('closed', () => { panelWin = null; });
    panelWin.webContents.once('did-finish-load', () => panelWin && panelWin.webContents.send('panel:tab', tab));
    panelWin.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  } else {
    if (panelWin.isMinimized()) panelWin.restore();
    panelWin.show(); panelWin.focus();
    panelWin.webContents.send('panel:tab', tab);
  }
  if (win && win.isVisible()) win.hide();
}
ipcMain.handle('panel:open', (_e, tab) => { openPanel(['history', 'mine', 'plan', 'profile', 'dev'].includes(tab) ? tab : 'history'); });
ipcMain.handle('screen:capture', async () => { await onScreenHotkey(); return true; });

function placeNearCursor() {
  const pt = screen.getCursorScreenPoint();
  const wa = screen.getDisplayNearestPoint(pt).workArea;
  const [w, h] = win.getSize();
  let x = pt.x + 12, y = pt.y + 16;
  if (x + w > wa.x + wa.width) x = wa.x + wa.width - w - 8;
  if (y + h > wa.y + wa.height) y = wa.y + wa.height - h - 8;
  win.setPosition(Math.max(wa.x, x), Math.max(wa.y, y), false);
}
function present(payload) {
  placeNearCursor();
  win.show(); win.focus();
  win.webContents.send('ctx', payload);
}

// ---------- clipboard helpers ----------
function snapshotClipboard() {
  const image = clipboard.readImage();
  return { text: clipboard.readText(), html: clipboard.readHTML(), rtf: clipboard.readRTF(), image: image.isEmpty() ? null : image };
}
function restoreClipboard(p) {
  if (!p.text && !p.html && !p.rtf && !p.image) { clipboard.clear(); return; }
  const data = {};
  if (p.text) data.text = p.text;
  if (p.html) data.html = p.html;
  if (p.rtf) data.rtf = p.rtf;
  if (p.image) data.image = p.image;
  clipboard.write(data);
}

// Press the hotkey -> copy the highlighted text -> put the user's clipboard back.
async function captureSelection() {
  // No keystroke automation here (Wayland, or xdotool missing): use what the user already copied.
  if (!keys.canAutomate()) return clipboard.readText().slice(0, MAX_TEXT);
  const prev = snapshotClipboard();
  clipboard.writeText('');
  await sleep(cfg.copyDelayMs); // let the user release the hotkey modifiers, or Ctrl+Shift+C is sent
  if (!keys.send('copy')) { restoreClipboard(prev); return ''; }
  let text = '';
  for (let i = 0; i < 20 && !text; i++) { await sleep(25); text = clipboard.readText(); }
  restoreClipboard(prev);
  return text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) : text;
}

async function onTextHotkey() {
  const text = (await captureSelection()).trim();
  lastShot = null;
  // The card opens straight away with the selection loaded; the actions are one click away inside it.
  present(text ? { text, source: 'selection', copyFailed: false }
    : { text: '', source: 'typed', copyFailed: true, manual: !keys.canAutomate() });
}

// ---------- screenshot: drag a region; the image itself goes to the model ----------
async function onScreenHotkey() {
  if (overlay) return;
  const d = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  win.hide();
  await sleep(120);
  const sf = d.scaleFactor;
  let sources;
  try {
    sources = await desktopCapturer.getSources({ types: ['screen'],
      thumbnailSize: { width: Math.round(d.bounds.width * sf), height: Math.round(d.bounds.height * sf) } });
  } catch { return; }
  const src = sources.find((s) => s.display_id === String(d.id)) || sources[0];
  if (!src) return;
  overlayInfo = { img: src.thumbnail, d };
  overlay = new BrowserWindow({
    x: d.bounds.x, y: d.bounds.y, width: d.bounds.width, height: d.bounds.height, frame: false, alwaysOnTop: true,
    skipTaskbar: true, resizable: false, movable: false, fullscreenable: false, show: false, enableLargerThanScreen: true,
    webPreferences: { preload: path.join(__dirname, 'renderer', 'select-preload.js'), contextIsolation: true },
  });
  overlay.setAlwaysOnTop(true, 'screen-saver');
  overlay.on('closed', () => { overlay = null; overlayInfo = null; });
  await overlay.loadFile(path.join(__dirname, 'renderer', 'select.html'));
  overlay.webContents.send('shot', src.thumbnail.toDataURL());
  overlay.show(); overlay.focus();
}

function closeOverlay() { if (overlay) { const o = overlay; overlay = null; o.close(); } }
ipcMain.on('select:cancel', closeOverlay);
ipcMain.on('select:done', async (_e, rect) => {
  const info = overlayInfo;
  closeOverlay();
  if (!info) return;
  const ratio = info.img.getSize().width / rect.viewW;
  const crop = info.img.crop({ x: Math.round(rect.x * ratio), y: Math.round(rect.y * ratio),
    width: Math.max(1, Math.round(rect.w * ratio)), height: Math.max(1, Math.round(rect.h * ratio)) });
  lastShot = crop;
  const shotId = rememberShot(crop);
  placeNearCursor(); win.show(); win.focus();
  win.webContents.send('shot:busy', { preview: crop.resize({ width: Math.min(380, crop.getSize().width) }).toDataURL() });
  // No OCR: the screenshot goes to the model as an image (the vision model reads it, then the reasoning model answers from what it read).
  win.webContents.send('ctx', {
    text: '', source: 'screen', confidence: 0, shotId,
    preview: crop.resize({ width: Math.min(380, crop.getSize().width) }).toDataURL(),
  });
});

function visualPayload(img) {
  const w = img.getSize().width;
  if (w > 1568) img = img.resize({ width: 1568 }); // fewer image tokens, same readability
  return img.toJPEG(80).toString('base64');
}

// ---------- IPC ----------
const running = new Map(); // request id -> AbortController, so the Stop button can cancel a streaming answer
ipcMain.handle('act', async (_e, req) => {
  const body = {
    action: String(req.action), source: req.source || 'selection',
    text: String(req.text || '').slice(0, MAX_TEXT), instruction: String(req.instruction || '').slice(0, 500),
    language: String(req.language || 'English').slice(0, 30), doc: !!req.doc,
    history: (req.history || []).slice(-6).map((m) => ({ role: m.role, content: String(m.content).slice(0, 2000) })),
  };
  if (req.useImage) {
    const img = (req.shotId && shots.get(String(req.shotId))) || (!req.shotId ? lastShot : null); // the screenshot this question is about
    if (!img) return { ok: false };
    body.source = 'screen_visual'; body.text = ''; body.image_b64 = visualPayload(img); body.mime = 'image/jpeg';
  }
  const ac = new AbortController();
  running.set(req.id, ac);
  try {
    await api.stream('/v1/act', body, (ev) => { if (win && !win.isDestroyed()) win.webContents.send('act:event', { id: req.id, ...ev }); }, ac.signal);
  } finally { running.delete(req.id); }
  return { ok: true };
});
ipcMain.handle('act:cancel', (_e, id) => { const ac = running.get(id); if (ac) ac.abort(); return true; });

ipcMain.handle('replace', async (_e, text) => {
  if (!keys.canAutomate()) { clipboard.writeText(String(text)); return false; } // card stays up and says "Copied"
  const prev = snapshotClipboard();
  clipboard.writeText(String(text));
  win.hide();           // focus returns to the app the text came from
  await sleep(200);
  const ok = keys.send('paste');
  if (ok) { await sleep(400); restoreClipboard(prev); }
  if (win && !win.isDestroyed()) win.showInactive(); // bring the card back without taking focus, so it can offer Undo
  return ok;            // false -> text is left on the clipboard for the user to paste
});
ipcMain.handle('undo', async () => { // Ctrl+Z in the app the text was pasted into
  win.hide(); await sleep(200);
  return keys.send('undo');
});
ipcMain.handle('copy', (_e, text) => { clipboard.writeText(String(text)); return true; });
ipcMain.handle('hide', () => { win.hide(); });
ipcMain.handle('pin', (_e, v) => { pinned = !!v; return pinned; });

// Dev tools: only reachable when config.json has devMode true, and the server still refuses unless DEV_MODE is on.
ipcMain.handle('dev', (_e, req) => {
  if (!cfg.devMode || !/^\/dev\/[a-z-]+$/.test(String(req && req.route))) return { ok: false, error: 'Dev mode is off.' };
  return req.method === 'GET' ? api.getJson(req.route) : api.postJson(req.route, req.body || {});
});

// Profile: the server is the source of truth. The name is also cached locally so the card can greet you instantly.
const ROUTES = { profile: '/profile', settings: '/settings', payments: '/payments/history' };
const nameFrom = (d) => String((d && (d.display_name || d.name || d.full_name)) || '').trim().slice(0, 60);
async function refreshProfile() {
  const r = await api.getJson(ROUTES.profile);
  if (r.ok) { const name = nameFrom(r.data); if (name !== store.settingsGet().displayName) store.settingsSet({ displayName: name }); }
  return r;
}
ipcMain.handle('profile:get', () => refreshProfile());
ipcMain.handle('profile:save', async (_e, p) => {
  const name = String((p && p.display_name) || '').trim().slice(0, 60); // empty clears the name
  const r = await api.patchJson(ROUTES.profile, { display_name: name });
  if (r.ok) store.settingsSet({ displayName: r.data && 'display_name' in r.data ? nameFrom(r.data) : name });
  return r;
});
ipcMain.handle('payments:history', async () => {
  const r = await api.getJson(ROUTES.payments);
  if (!r.ok) return r;
  const list = Array.isArray(r.data) ? r.data : (r.data.payments || r.data.items || []);
  return { ok: true, data: list };
});

// Settings: the device keeps a local copy (so the card is instant and works offline); the server keeps the account copy.
const TO_SERVER = { theme: 'theme', lang: 'language', textSize: 'text_size', actionsCollapsed: 'actions_collapsed', hotkey: 'hotkey' };
// The card uses sm/md/lg; the server stores small/medium/large.
const SIZE_OUT = { sm: 'small', md: 'medium', lg: 'large' };
const SIZE_IN = { small: 'sm', medium: 'md', large: 'lg' };
let textHotkey = '';
function setTextHotkey(accel) {
  const next = accel || cfg.hotkeyText;
  if (!next || next === textHotkey) return true;
  let ok = false;
  try { ok = globalShortcut.register(next, onTextHotkey); } catch { ok = false; }
  if (!ok) return false;
  if (textHotkey) globalShortcut.unregister(textHotkey);
  textHotkey = next;
  return true;
}
async function pullSettings() {
  if (!api.authState().loggedIn) return;
  const r = await api.getJson(ROUTES.settings);
  if (!r.ok) return r;
  const patch = {};
  // Only take what the account really saved, so a new account does not overwrite this device's own choices with defaults.
  const saved = Array.isArray(r.data.saved) ? r.data.saved : null;
  for (const [local, remote] of Object.entries(TO_SERVER)) {
    if (saved && !saved.includes(remote)) continue;
    let v = r.data[remote];
    if (local === 'textSize') v = SIZE_IN[v];
    if (v !== undefined && v !== null) patch[local] = v;
  }
  if (patch.hotkey && !setTextHotkey(patch.hotkey)) delete patch.hotkey; // keep the working shortcut if this one is taken
  const next = store.settingsSet(patch); applySettings(next); refreshTray();
  return r;
}
ipcMain.handle('settings:pull', async () => { await pullSettings(); return store.settingsGet(); });

ipcMain.handle('auth:state', () => api.authState());
// One fresh token per request (a token works once). undefined = the check is off in config.json.
const captchaToken = (e) => (cfg.captcha ? captcha.getToken(cfg.apiUrl, BrowserWindow.fromWebContents(e.sender)) : Promise.resolve(undefined));
ipcMain.handle('auth:signin', async (e, { email, password }) => { try { const r = { ok: true, ...(await api.signIn(email, password, await captchaToken(e))) }; refreshProfile(); pullSettings(); return r; } catch (e) { return { ok: false, error: e.message, unconfirmed: !!e.unconfirmed }; } });
ipcMain.handle('auth:signup', async (e, { email, password }) => { try { return { ok: true, ...(await api.signUp(email, password, await captchaToken(e))) }; } catch (e) { return { ok: false, error: e.message }; } });
const CODE_TYPES = ['signup', 'recovery'];
ipcMain.handle('auth:verify', async (_e, { email, code, type }) => {
  if (!CODE_TYPES.includes(type)) return { ok: false, error: 'Unknown request.' };
  try {
    const r = { ok: true, ...(await api.verifyCode(email, String(code || '').replace(/\D/g, ''), type)) };
    if (!r.recovery) { refreshProfile(); pullSettings(); }
    return r;
  } catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('auth:sendcode', async (e, { email, type }) => {
  if (!CODE_TYPES.includes(type)) return { ok: false, error: 'Unknown request.' };
  try { await api.sendCode(email, type, await captchaToken(e)); return { ok: true }; } catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('auth:newpassword', async (_e, { password }) => {
  try { const r = { ok: true, ...(await api.setNewPassword(password)) }; refreshProfile(); pullSettings(); return r; }
  catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle('auth:cancelrecovery', () => { api.cancelRecovery(); return true; });
ipcMain.handle('auth:signout', () => { api.signOut(); store.settingsSet({ displayName: '' }); return true; });
ipcMain.handle('me', () => api.getJson('/me'));
ipcMain.handle('plans', () => api.getJson('/plans'));
// What buying a plan would do right now (start, renew, upgrade or switch later), or why it is refused. Nothing is charged.
ipcMain.handle('quote', (_e, plan) => api.getJson(`/payments/quote?plan=${encodeURIComponent(String(plan || '').slice(0, 40))}`));
ipcMain.handle('checkout', async (_e, plan) => {
  const r = await api.postJson('/payments/checkout', { plan });
  if (r.ok) {
    try { const u = new URL(r.data.authorization_url); if (u.protocol === 'https:') await shell.openExternal(u.href); } catch {}
  }
  return r;
});

ipcMain.handle('history:list', () => store.histList());
ipcMain.handle('history:add', (_e, e) => { store.histAdd(e); return true; });
ipcMain.handle('history:clear', () => { store.histClear(); store.chatsClear(); shots.clear(); lastShot = null; return true; });
ipcMain.handle('chats:list', () => store.chatsList());
ipcMain.handle('chats:get', (_e, id) => store.chatGet(String(id)));
ipcMain.handle('chats:save', (_e, c) => store.chatSave(c));
ipcMain.handle('chats:delete', (_e, id) => store.chatDelete(String(id)));
// Continue a saved chat: bring the card up next to the pointer with that conversation loaded.
ipcMain.handle('chats:resume', (_e, id) => {
  const c = store.chatGet(String(id));
  if (!c || !win || win.isDestroyed()) return false;
  placeNearCursor();
  win.show(); win.focus();
  win.webContents.send('chat:resume', c);
  return true;
});
async function withDialog(fn) { suspendHide++; try { return await fn(); } finally { suspendHide--; } }
ipcMain.handle('history:export', (e) => withDialog(async () => {
  const r = await dialog.showSaveDialog(BrowserWindow.fromWebContents(e.sender), { defaultPath: 'lysten-history.json', filters: [{ name: 'JSON', extensions: ['json'] }] });
  if (r.canceled || !r.filePath) return { ok: false };
  fs.writeFileSync(r.filePath, JSON.stringify(store.histList(), null, 2));
  return { ok: true };
}));
// ---------- documents: save text as Word or PDF ----------
const savedDocs = new Set(); // only files Lysten itself just wrote can be revealed
async function pdfFromHtml(html) {
  const tmp = path.join(os.tmpdir(), `lysten-${Date.now()}.html`);
  fs.writeFileSync(tmp, html);
  const w = new BrowserWindow({ show: false, webPreferences: { sandbox: true, javascript: false } });
  try {
    await w.loadFile(tmp);
    return await w.webContents.printToPDF({ pageSize: 'A4', margins: { top: 0.8, bottom: 0.8, left: 0.9, right: 0.9 } });
  } finally { w.destroy(); fs.rm(tmp, () => {}); }
}
ipcMain.handle('doc:save', (e, req) => withDialog(async () => {
  const format = req && req.format;
  const text = String((req && req.text) || '');
  if (format !== 'docx' && format !== 'pdf') return { ok: false, error: 'Unknown format.' };
  if (!text.trim()) return { ok: false, error: 'There is no text to save.' };
  const blocks = doc.parse(text);
  const r = await dialog.showSaveDialog(BrowserWindow.fromWebContents(e.sender), {
    defaultPath: path.join(app.getPath('downloads'), `${doc.fileName(blocks)}.${format}`),
    filters: [format === 'pdf' ? { name: 'PDF', extensions: ['pdf'] } : { name: 'Word document', extensions: ['docx'] }],
  });
  if (r.canceled || !r.filePath) return { ok: false, canceled: true };
  try {
    fs.writeFileSync(r.filePath, format === 'docx' ? await doc.toDocx(blocks) : await pdfFromHtml(doc.toHtml(blocks)));
    savedDocs.add(r.filePath);
    return { ok: true, path: r.filePath };
  } catch { return { ok: false, error: 'Could not create the file. Try another folder.' }; }
}));
ipcMain.handle('doc:show', (_e, p) => { if (savedDocs.has(p)) shell.showItemInFolder(p); return true; });

ipcMain.handle('history:import', (e) => withDialog(async () => {
  const r = await dialog.showOpenDialog(BrowserWindow.fromWebContents(e.sender), { properties: ['openFile'], filters: [{ name: 'JSON', extensions: ['json'] }] });
  if (r.canceled || !r.filePaths[0]) return { ok: false };
  try { return { ok: true, count: store.histImport(JSON.parse(fs.readFileSync(r.filePaths[0], 'utf8'))) }; }
  catch (e) { return { ok: false, error: e.message }; }
}));

ipcMain.handle('custom:list', () => store.customList());
ipcMain.handle('custom:save', (_e, a) => { try { return { ok: true, list: store.customSave(a) }; } catch (e) { return { ok: false, error: e.message }; } });
ipcMain.handle('custom:delete', (_e, id) => store.customDelete(id));

function applySettings(s) {
  nativeTheme.themeSource = s.theme;
  app.setLoginItemSettings({ openAtLogin: !!s.autostart });
}
ipcMain.handle('settings:get', () => store.settingsGet());
ipcMain.handle('settings:set', async (_e, patch) => {
  if (patch.hotkey !== undefined && !setTextHotkey(patch.hotkey)) return { ...store.settingsGet(), error: 'That shortcut is not available. Try another combination.' };
  const remote = {};
  for (const [local, name] of Object.entries(TO_SERVER)) {
    if (patch[local] === undefined) continue;
    const v = local === 'textSize' ? SIZE_OUT[patch[local]] : patch[local];
    if (v !== undefined) remote[name] = v;
  }
  if (Object.keys(remote).length && api.authState().loggedIn) {
    const r = await api.patchJson(ROUTES.settings, remote);
    // The server refused it (and changed nothing): do the same here. If we are just offline, keep it on this device.
    if (!r.ok && !r.offline && !r.auth) { if (patch.hotkey !== undefined) setTextHotkey(store.settingsGet().hotkey); return { ...store.settingsGet(), error: r.error }; }
  }
  const s = store.settingsSet(patch); applySettings(s); refreshTray(); return s;
});

ipcMain.handle('revision', async (_e, kind) => {
  const items = store.histList().filter((h) => h.input && h.output).slice(0, 10)
    .map((h) => ({ text: h.input.slice(0, 1500), answer: h.output.slice(0, 1500) }));
  if (!items.length) return { ok: false, error: 'Use Lysten on some study text first, then build a revision pack.' };
  return api.postJson('/v1/revision-pack', { kind: kind === 'quiz' ? 'quiz' : 'flashcards', items });
});

// ---------- tray ----------
function trayIcon() {
  const f = nativeTheme.shouldUseDarkColors ? 'tray-light.png' : 'tray-dark.png';
  return nativeImage.createFromPath(path.join(__dirname, 'assets', f)).resize({ width: 18, height: 18 });
}
function refreshTray() {
  if (!tray) return;
  tray.setImage(trayIcon());
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open Lysten', click: () => present({ text: '', source: 'typed', copyFailed: false }) },
    { label: 'Read the screen', click: () => onScreenHotkey() },
    { label: 'History, plans and settings', click: () => openPanel('history') },
    { type: 'separator' },
    ...(process.platform === 'win32' ? [{ label: 'Start with Windows', type: 'checkbox', checked: !!store.settingsGet().autostart,
      click: (i) => { const s = store.settingsSet({ autostart: i.checked }); applySettings(s); } }] : []),
    { label: 'Quit Lysten', click: () => { quitting = true; app.quit(); } },
  ]));
}

app.whenReady().then(() => {
  api.init(cfg);
  applySettings(store.settingsGet());
  createWindow();
  tray = new Tray(trayIcon());
  tray.setToolTip('Lysten');
  tray.on('click', () => present({ text: '', source: 'typed', copyFailed: false }));
  nativeTheme.on('updated', refreshTray);
  refreshTray();

  // Global shortcuts are rollback/fallback controls; users can change them in config.json.
  const shortcutErrors = [];
  { const mine = store.settingsGet().hotkey; if (!setTextHotkey(mine) && !(mine && setTextHotkey(cfg.hotkeyText))) shortcutErrors.push(mine || cfg.hotkeyText); }
  if (cfg.hotkeyScreen) { const ok = globalShortcut.register(cfg.hotkeyScreen, onScreenHotkey); if (!ok) shortcutErrors.push(cfg.hotkeyScreen); }
  if (shortcutErrors.length) dialog.showErrorBox('Lysten', `These optional shortcuts could not be registered: ${shortcutErrors.join(', ')}. You can still use the visible controls.`);

  if (api.authState().loggedIn) { refreshProfile(); pullSettings(); }
  keys.warm();        // start the keystroke helper now so the first hotkey is instant
});

app.on('second-instance', () => present({ text: '', source: 'typed', copyFailed: false }));
app.on('window-all-closed', (e) => e.preventDefault());
app.on('before-quit', () => { quitting = true; });
app.on('will-quit', () => { globalShortcut.unregisterAll(); keys.dispose(); });
