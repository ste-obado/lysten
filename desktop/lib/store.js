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

module.exports = { histList, histAdd, histClear, histImport, customList, customSave, customDelete,
  settingsGet, settingsSet, saveSession, loadSession, clearSession };
