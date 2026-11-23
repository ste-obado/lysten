// Fake Electron bridge so the card can be previewed in a normal browser: npm run dev
const listeners = {};
const emit = (ch, p) => (listeners[ch] || []).forEach((f) => f(p));
const store = { theme: 'system', textSize: 'md', lang: 'English' };
const REMAIN = { text_day: { left: 27, limit: 30, used: 3 }, visual_week: { left: 3, limit: 3, used: 0 } };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const timers = {};

window.lysten = {
  platform: 'win32',
  authState: async () => ({ loggedIn: true, requireLogin: true }),
  me: async () => ({ ok: true, data: { tier: 'free', remaining: REMAIN, dev: true } }),
  custom: { list: async () => [{ id: 'c1', name: 'Explain like a first-year', prompt: 'Explain simply.' }] },
  settings: { get: async () => ({ ...store }), set: async (p) => Object.assign(store, p) },
  history: { add: async () => true },
  chats: { save: async () => true, list: async () => [], get: async () => null, remove: async () => true, resume: async () => true },
  act: async (req) => {
    const words = 'Photosynthesis is how plants turn sunlight, water and carbon dioxide into sugar and oxygen. It happens in the chloroplasts, where chlorophyll captures light. The sugar feeds the plant, and the oxygen is released into the air.'.split(' ');
    (async () => {
      for (const w of words) { await wait(60); if (timers[req.id] === 'stop') return; emit('act:event', { id: req.id, type: 'delta', t: w + ' ' }); }
      REMAIN.text_day.left -= 1;
      emit('act:event', { id: req.id, type: 'done', tier: 'free', remaining: REMAIN, debug: { model: 'mock', source: req.source, first_token_ms: 60, total_ms: 4000 } });
    })();
    return { ok: true };
  },
  cancel: async (id) => { timers[id] = 'stop'; return true; },
  replace: async () => true, undo: async () => true, copy: async () => true,
  hide: async () => {}, resize: async () => {}, setPinned: async () => true, openPanel: async () => {},
  on: (ch, cb) => { (listeners[ch] = listeners[ch] || []).push(cb); },
};
// A selection arrives shortly after load, like pressing the hotkey.
setTimeout(() => emit('ctx', { text: 'Photosynthesis converts light energy into chemical energy stored in glucose.', source: 'selection' }), 150);
