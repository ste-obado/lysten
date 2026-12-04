// @vitest-environment jsdom
// Screenshots under 90% OCR confidence go to the vision model with the image; the card falls back to the OCR text if that allowance is used up.
import { describe, it, expect, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { ocrIsWeak } from './lib.js';

const handlers = {}; let acts; let hook; let n = 0;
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
const shot = (o) => ({ text: '', source: 'screen', confidence: 95, preview: 'data:x', copyFailed: false, manual: false, shotId: `s${++n}`, ...o });
const T = 'Question 13 Why should you avoid deprecated tags like <b> and <font>? A. reserved B. complexity C. use CSS for styling';
async function start(ctx) { install(); vi.resetModules(); const { useCard } = await import('./useCard.js'); hook = renderHook(() => useCard()); await act(async () => {}); await act(async () => { handlers.ctx(ctx); }); }
const ask = async (q, finish = true) => {
  await act(async () => { hook.result.current.ask(q); }); const r = acts[acts.length - 1];
  if (finish) await act(async () => { handlers['act:event']({ id: r.id, type: 'delta', t: 'ok' }); handlers['act:event']({ id: r.id, type: 'done', remaining: {}, tier: 'free' }); });
  return r;
};

describe('the 90% OCR rule', () => {
  it('weak means under 90% confidence or hardly any text', () => {
    expect(ocrIsWeak({ confidence: 89, text: T })).toBe(true);
    expect(ocrIsWeak({ confidence: 90, text: T })).toBe(false);
    expect(ocrIsWeak({ confidence: 97, text: 'ok' })).toBe(true);
    expect(ocrIsWeak({ confidence: 0, text: T })).toBe(true);
  });
  it('85% OCR: the image goes with the question; 95%: the text does', async () => {
    await start(shot({ text: T, confidence: 85 })); const a = await ask('just give the answer');
    expect(a.useImage).toBe(true); expect(a.shotId).toMatch(/^s/);
    await start(shot({ text: T, confidence: 95 })); const b = await ask('just give the answer');
    expect(b.useImage).toBe(false); expect(b.text).toBe(T);
  });
});

describe('image allowance used up', () => {
  it('a screenshot sent as an image only because OCR was weak is re-sent as text, with a note', async () => {
    await start(shot({ text: T, confidence: 80 }));
    const first = await ask('just give the answer', false); expect(first.useImage).toBe(true);
    await act(async () => { handlers['act:event']({ id: first.id, type: 'limit', counter: 'visual', period: 'week' }); });
    await act(async () => { await new Promise((r) => setTimeout(r, 5)); });
    const again = acts[acts.length - 1];
    expect(acts.length).toBe(2); expect(again.useImage).toBe(false); expect(again.text).toBe(T);
    expect(hook.result.current.notice.text).toMatch(/used up/);
  });
  it('a question about the picture itself (chart, colours) is not silently downgraded', async () => {
    await start(shot({ text: T, confidence: 80 }));
    const first = await ask('what colour is the chart', false); expect(first.useImage).toBe(true);
    await act(async () => { handlers['act:event']({ id: first.id, type: 'limit', counter: 'visual', period: 'week' }); });
    await act(async () => { await new Promise((r) => setTimeout(r, 5)); });
    expect(acts.length).toBe(1); expect(hook.result.current.notice.text).toMatch(/visual analyses/);
  });
  it('with no readable text there is nothing to fall back to, so the normal limit message shows', async () => {
    await start(shot({ text: '', confidence: 0 }));
    const first = await ask('solve these', false); expect(first.useImage).toBe(true);
    await act(async () => { handlers['act:event']({ id: first.id, type: 'limit', counter: 'visual', period: 'week' }); });
    await act(async () => { await new Promise((r) => setTimeout(r, 5)); });
    expect(acts.length).toBe(1); expect(hook.result.current.notice.text).toMatch(/visual analyses/);
  });
});

describe('incomplete OCR: a question stem with no options', () => {
  it('goes to the image first even at 95% confidence (real Q6 log strings)', async () => {
    for (const text of [
      'Question 6\nHow do you correctly encode the string [E315 aed using HTML entities?\nx',
      'Question 6\nHow do you correctly encode the string [E315 aed using HTML entities?\n| X',
    ]) {
      await start(shot({ text, confidence: 95 }));
      const r = await ask('just give the answer', false);
      expect(r.useImage).toBe(true); expect(r.source).toBe('screen_visual');
    }
  });
  it('a complete question at 95% still stays on the fast text path', async () => {
    await start(shot({ text: T, confidence: 95 }));
    const r = await ask('just give the answer', false);
    expect(r.useImage).toBe(false); expect(r.source).toBe('screen_ocr');
  });
});

describe('a custom action chip on an incomplete screenshot', () => {
  it('uses the image, like a typed question (real log: custom + screen_ocr + stem only)', async () => {
    await start(shot({ text: 'Question 6\nHow do you correctly encode the string [E315 aed using HTML entities?\n\u2014\u2014\u2014\u2014\u2014\u2014\u2014\u2014', confidence: 96 }));
    await act(async () => { hook.result.current.run('custom', { instruction: 'just give the answer', name: 'Answer' }); });
    const r = acts[acts.length - 1];
    expect(r.useImage).toBe(true); expect(r.source).toBe('screen_visual'); expect(r.action).toBe('chat');
  });
  it('a complete screenshot keeps the custom action on the text path', async () => {
    await start(shot({ text: T, confidence: 96 }));
    await act(async () => { hook.result.current.run('custom', { instruction: 'just give the answer', name: 'Answer' }); });
    const r = acts[acts.length - 1];
    expect(r.useImage).toBe(false); expect(r.action).toBe('custom'); expect(r.source).toBe('screen_ocr');
  });
});
