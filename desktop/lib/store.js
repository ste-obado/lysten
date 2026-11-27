// Local-first storage: history, custom actions, settings and the (encrypted) login session.
const { app, safeStorage } = require('electron');
const fs = require('fs');
const path = require('path');

const file = (n) => path.join(app.getPath('userData'), n);
function readJson(n, d) { try { return JSON.parse(fs.readFileSync(file(n), 'utf8')); } catch { return d; } }
function writeJson(n, v) { fs.writeFileSync(file(n), JSON.stringify(v)); }

// ---- history (never leaves the device unless the user exports it)
const HIST = 'history.json';
const MAX_HIST = 500;
const histList = () => readJson(HIST, []);
function histAdd(e) {
  const list = histList();
  list.unshift({
    id: e.id || `${Date.now()}${Math.random().toString(36).slice(2, 6)}`,
    ts: Date.now(),
    action: String(e.action || '').slice(0, 40),
    input: String(e.input || '').slice(0, 2000),
    output: String(e.output || '').slice(0, 4000),
  });
  writeJson(HIST, list.slice(0, MAX_HIST));
}
const histClear = () => writeJson(HIST, []);
function histImport(arr) {
  if (!Array.isArray(arr)) throw new Error('Not a Lysten history file');
  const clean = arr.filter((x) => x && typeof x.id === 'string' && typeof x.ts === 'number')
    .map((x) => ({ id: x.id, ts: x.ts, action: String(x.action || '').slice(0, 40),
      input: String(x.input || '').slice(0, 2000), output: String(x.output || '').slice(0, 4000) }));
  const byId = new Map(histList().map((x) => [x.id, x]));
  clean.forEach((x) => byId.set(x.id, x));
  const merged = [...byId.values()].sort((a, b) => b.ts - a.ts).slice(0, MAX_HIST);
  writeJson(HIST, merged);
  return clean.length;
}

// ---- chats (a conversation = several exchanges; stays on this device)
const CHATS = 'chats.json';
const MAX_CHATS = 200;
const chatsAll = () => readJson(CHATS, []);
const str = (v, n) => String(v == null ? '' : v).slice(0, n);
function cleanChat(c) {
  if (!c || typeof c.id !== 'string' || !Array.isArray(c.messages)) return null;
  const messages = c.messages.slice(-40).map((m) => {
    if (m && m.role === 'divider') return { role: 'divider', text: str(m.text, 120), link: m.link ? str(m.link, 60) : undefined };
    if (m && (m.role === 'user' || m.role === 'assistant')) {
      // sel = which highlights this exchange was about; local = answered on this computer (never sent to the model)
      const sel = Array.isArray(m.sel) ? m.sel.slice(0, 4).map((x) => str(x, 40)) : undefined;
      return { role: m.role, label: str(m.label, 80), content: str(m.content, 4000), sel, local: m.local ? true : undefined };
    }
    return null;
  }).filter(Boolean);
  // Everything the user highlighted in this chat (kept per chat, so selections never leak between conversations).
  const KINDS = ['error', 'data', 'code', 'text'];
  const selections = (Array.isArray(c.selections) ? c.selections : []).slice(-12)
    .filter((s) => s && typeof s.id === 'string' && typeof s.text === 'string')
    .map((s) => ({ id: str(s.id, 40), text: str(s.text, 6000), kind: KINDS.includes(s.kind) ? s.kind : 'text', label: str(s.label, 60),
      source: str(s.source, 20) || 'selection', at: Number(s.at) || Date.now() }));
  const known = new Set(selections.map((s) => s.id));
  const pick = (id) => (typeof id === 'string' && known.has(id) ? id : undefined);
  return { id: str(c.id, 60), created: Number(c.created) || Date.now(), ts: Date.now(), title: str(c.title, 80) || 'Chat',
    source: str(c.source, 300), parentId: c.parentId ? str(c.parentId, 60) : undefined,
    turns: Math.max(0, Math.min(100, Number(c.turns) || 0)), cap: Math.max(1, Math.min(100, Number(c.cap) || 8)), full: !!c.full, messages,
    selections, activeSel: pick(c.activeSel), focusSel: pick(c.focusSel) };
}
function chatSave(c) {
  const clean = cleanChat(c);
  if (!clean) return false;
  const list = chatsAll().filter((x) => x.id !== clean.id);
  list.unshift(clean);
  writeJson(CHATS, list.slice(0, MAX_CHATS));
  return true;
}
function chatsList() { // summaries only: the full text is loaded when a chat is opened
  const all = chatsAll();
  const title = new Map(all.map((c) => [c.id, c.title]));
  return all.map(({ id, ts, title: t, source, turns, cap, full, parentId }) => ({ id, ts, title: t, source, turns, cap, full, parentId, parentTitle: parentId ? title.get(parentId) : undefined }));
}
const chatGet = (id) => chatsAll().find((c) => c.id === id) || null;
const chatDelete = (id) => { writeJson(CHATS, chatsAll().filter((c) => c.id !== id)); return true; };
const chatsClear = () => writeJson(CHATS, []);

// ---- custom actions
const CUSTOM = 'custom.json';
const customList = () => readJson(CUSTOM, []);
function customSave(a) {
  const name = String(a.name || '').trim().slice(0, 30);
  const prompt = String(a.prompt || '').trim().slice(0, 500);
  if (!name || !prompt) throw new Error('Give the action a name and a prompt.');
  const list = customList();
  if (list.length >= 20) throw new Error('You can save up to 20 custom actions.');
  list.push({ id: `c${Date.now()}`, name, prompt });
  writeJson(CUSTOM, list);
  return list;
}
function customDelete(id) { const l = customList().filter((x) => x.id !== id); writeJson(CUSTOM, l); return l; }

// ---- settings
const settingsGet = () => ({ theme: 'system', autostart: false, ...readJson('settings.json', {}) });
function settingsSet(patch) { const s = { ...settingsGet(), ...patch }; writeJson('settings.json', s); return s; }

// ---- session (encrypted with the OS keychain; memory-only if encryption is unavailable)
let memSession = null;
function saveSession(s) {
  memSession = s;
  if (safeStorage.isEncryptionAvailable()) fs.writeFileSync(file('session.bin'), safeStorage.encryptString(JSON.stringify(s)));
}
function loadSession() {
  if (memSession) return memSession;
  try {
    if (!safeStorage.isEncryptionAvailable()) return null;
    memSession = JSON.parse(safeStorage.decryptString(fs.readFileSync(file('session.bin'))));
    return memSession;
  } catch { return null; }
}
function clearSession() { memSession = null; try { fs.unlinkSync(file('session.bin')); } catch {} }

module.exports = { histList, histAdd, histClear, histImport, chatSave, chatsList, chatGet, chatDelete, chatsClear, customList, customSave, customDelete,
  settingsGet, settingsSet, saveSession, loadSession, clearSession };
