// @vitest-environment jsdom
// Multi-turn screenshot chats, driven through the real useCard hook.
import { describe, it, expect, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';

const handlers = {}; let acts; let hook;
function install() {
  acts = [];
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  window.ResizeObserver = class { observe() {} disconnect() {} };
  const ok = (v) => vi.fn(async () => v);
  window.lysten = { on: (c, cb) => { handlers[c] = cb; }, settings: { get: ok({ theme: 'system', textSize: 'md', lang: 'English' }), set: ok({}) },
    authState: ok({ loggedIn: true }), me: ok({ ok: true, data: { remaining: {}, tier: 'free' } }), custom: { list: ok([]) },
    chats: { list: ok([]), save: ok(true), get: ok(null) }, history: { add: ok(true) }, act: vi.fn(async (r) => { acts.push(r); return { ok: true }; }),
    cancel: ok(true), resize: ok(true), hide: ok(true) };
}
let shotN = 0;
const shot = (o) => ({ text: '', source: 'screen', confidence: 90, preview: 'data:x', copyFailed: false, manual: false, shotId: (o && o.source && o.source !== 'screen') ? null : `shot${++shotN}`, ...o });
async function start(ctx) {
  install(); vi.resetModules(); const { useCard } = await import('./useCard.js');
  hook = renderHook(() => useCard()); await act(async () => {}); await act(async () => { handlers.ctx(ctx); });
}
const ask = async (q) => {
  await act(async () => { hook.result.current.ask(q); }); const r = acts[acts.length - 1];
  await act(async () => { handlers['act:event']({ id: r.id, type: 'delta', t: 'answer' }); handlers['act:event']({ id: r.id, type: 'done', remaining: {}, tier: 'free' }); });
  return r;
};
const CLEAR = 'Question 1. Explain the difference between TCP and UDP in detail. Question 2. What is DNS?';

describe('screenshot chats stay consistent', () => {
  for (const [name, ctx] of [['no readable text', shot({ text: '', confidence: 0 })], ['weak OCR', shot({ text: 'a b', confidence: 20 })]]) {
    it(`${name}: the image goes with questions about it, not with unrelated ones`, async () => {
      await start(ctx);
      expect((await ask('solve these')).useImage).toBe(true);
      expect((await ask('what about question 3')).useImage).toBe(true);
      for (const q of ['give me hello world in c#', 'what of python', 'programme in c#']) {
        const r = await ask(q); expect(r.useImage, q).toBe(false); expect(r.text, q).toBe('');
        if (q !== 'give me hello world in c#') expect(r.history.length, q).toBeGreaterThan(0);
      }
    });
  }
  it('clear OCR: text goes with questions about it, fragments keep history without it', async () => {
    await start(shot({ text: CLEAR, confidence: 95 }));
    expect((await ask('solve these')).text).toBe(CLEAR);
    for (const q of ['what of python', 'programme in c#']) { const r = await ask(q); expect(r.text, q).toBe(''); expect(r.history.length, q).toBeGreaterThan(0); }
  });
  it('a second screenshot in the same chat becomes the one the image belongs to', async () => {
    await start(shot({ text: '', confidence: 0 }));
    await ask('solve these');
    await act(async () => { handlers.ctx(shot({ text: '', confidence: 0 })); });
    const r = await ask('and this one?'); expect(r.useImage).toBe(true); expect(r.history.length).toBeGreaterThan(0);
  });
});
