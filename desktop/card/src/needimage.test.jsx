// @vitest-environment jsdom
// The text model answers NEED_IMAGE when OCR text is unusable in a way the app's own checks missed (real case: an LP problem cut off mid-table).
// The card then asks again with the screenshot, once, and says why. A cut-off answer is announced.
import { describe, it, expect, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';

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
const shot = (o) => ({ text: '', source: 'screen', confidence: 96, preview: 'data:x', copyFailed: false, manual: false, shotId: `s${++n}`, ...o });
async function start(ctx) { install(); vi.resetModules(); const { useCard } = await import('./useCard.js'); hook = renderHook(() => useCard()); await act(async () => {}); await act(async () => { handlers.ctx(ctx); }); }
const tick = () => act(async () => { await new Promise((r) => setTimeout(r, 10)); });
const CLEAN = 'Question 13 Why should you avoid deprecated tags like <b> and <font>? A. reserved B. complexity C. use CSS for styling';

describe('NEED_IMAGE from the text model', () => {
  it('drops the empty turn and asks again once, with the screenshot', async () => {
    await start(shot({ text: CLEAN, confidence: 96 }));
    await act(async () => { hook.result.current.ask('just give the answer'); });
    const first = acts[acts.length - 1]; expect(first.useImage).toBe(false); expect(first.source).toBe('screen_ocr');
    await act(async () => { handlers['act:event']({ id: first.id, type: 'need_image' }); }); await tick();
    expect(acts.length).toBe(2);
    const second = acts[1]; expect(second.useImage).toBe(true); expect(second.source).toBe('screen_visual'); expect(second.instruction).toBe('just give the answer');
    expect(second.shotId).toMatch(/^s\d+/);
    expect(hook.result.current.thread.filter((m) => m.kind === 'user').length).toBe(1); // the failed attempt left no trace
    expect(hook.result.current.notice.text).toMatch(/screenshot itself/);
  });
  it('does not loop: the image turn is never asked again', async () => {
    await start(shot({ text: CLEAN, confidence: 96 }));
    await act(async () => { hook.result.current.ask('answer'); });
    await act(async () => { handlers['act:event']({ id: acts[0].id, type: 'need_image' }); }); await tick();
    await act(async () => { handlers['act:event']({ id: acts[1].id, type: 'need_image' }); }); await tick(); // even if one arrived for the image turn
    expect(acts.length).toBe(2);
  });
});

describe('an answer cut off at the output cap', () => {
  it('tells the user to type continue', async () => {
    await start(shot({ text: CLEAN, confidence: 96 }));
    await act(async () => { hook.result.current.ask('explain'); });
    const r = acts[0];
    await act(async () => { handlers['act:event']({ id: r.id, type: 'delta', t: 'half an ans' }); handlers['act:event']({ id: r.id, type: 'done', remaining: {}, tier: 'free', truncated: true }); });
    expect(hook.result.current.notice.text).toMatch(/cut off.*continue/);
  });
});

describe('no OCR: a screenshot always reaches the model as an image', () => {
  const LP = 'HQ furniture Ltd. makes tables and chairs. M1 200 hours, M2 400. Table | Chair, M1 7 | 4, M2 5 | 5. Profit 50 and 30. Maximise profit.';
  it.each([['explain', 'Explain this'], ['summarize', 'Summarize this'], ['simplify', 'Explain this in simpler words'], ['define', 'Define the key terms in this']])('%s chip', async (action, ask) => {
    await start(shot({ text: '', confidence: 0 }));
    await act(async () => { hook.result.current.run(action); });
    const r = acts[acts.length - 1];
    expect(r.useImage).toBe(true); expect(r.source).toBe('screen_visual'); expect(r.action).toBe('chat'); expect(r.instruction).toBe(ask);
  });
  it('custom chip and typed question', async () => {
    await start(shot({ text: '', confidence: 0 }));
    await act(async () => { hook.result.current.run('custom', { instruction: 'just give the answer', name: 'Answer' }); });
    expect(acts[0].useImage).toBe(true); expect(acts[0].instruction).toBe('just give the answer');
  });
  it('after the screenshot was read, follow-ups use that text and need no second image', async () => {
    await start(shot({ text: '', confidence: 0 }));
    await act(async () => { hook.result.current.ask('just give the answer'); });
    const first = acts[0]; expect(first.useImage).toBe(true);
    await act(async () => { handlers['act:event']({ id: first.id, type: 'screen_text', text: LP }); handlers['act:event']({ id: first.id, type: 'delta', t: 'Answer: 50 chairs' }); handlers['act:event']({ id: first.id, type: 'done', remaining: {}, tier: 'free' }); });
    await act(async () => { hook.result.current.ask('explain'); });
    const second = acts[1]; expect(second.useImage).toBe(false);
    expect(second.text).toContain('HQ furniture');
  });
});
