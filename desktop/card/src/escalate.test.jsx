// @vitest-environment jsdom
// One image analysis per screenshot: OCR under 90% -> image once; a negative reply to an OCR answer -> image once; then the vision
// model's own transcript is the screenshot's text and later questions cost nothing.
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
// finish a turn; `transcript` is sent the way the backend does it, before "done"
const ask = async (q, { answer = 'ok', transcript } = {}) => {
  await act(async () => { hook.result.current.ask(q); }); const r = acts[acts.length - 1];
  await act(async () => {
    handlers['act:event']({ id: r.id, type: 'delta', t: answer });
    if (transcript) handlers['act:event']({ id: r.id, type: 'screen_text', text: transcript });
    handlers['act:event']({ id: r.id, type: 'done', remaining: {}, tier: 'free' });
  });
  return r;
};
const images = () => acts.filter((a) => a.useImage).length;

const GARBLED = 'How do you correctly encode the string [E315 aed using HTML entities? A. &amp;lt;Comp.&amp;gt; B. &quot;&lt;&amp;Comp.&gt;&quot;&trade; C. x';
const TRUE_Q = 'Question 6 How do you correctly encode the string "<&Comp.>\u2122" using HTML entities?\nA. one\nB. &quot;&lt;&amp;Comp.&gt;&quot;&trade;\nC. three';

describe('your Question 6 test: OCR at 84% read the string as [E315 aed', () => {
  it('goes to the image first (84% is under 90%), and the follow-ups after it cost nothing', async () => {
    await start(shot({ text: GARBLED, confidence: 84 }));
    const first = await ask('just give the answer', { answer: 'B', transcript: TRUE_Q });
    expect(first.useImage).toBe(true);
    for (const q of ['there is no choice like that', 'where did this come from', 'what was the question', 'are you sure', 'it is wrong']) {
      const r = await ask(q); expect(r.useImage, q).toBe(false);
      expect(r.text, q).toContain('"<&Comp.>\u2122"'); expect(r.text, q).not.toContain('[E315 aed'); // the vision model's text replaced the OCR
    }
    expect(images()).toBe(1); // one image analysis for the whole conversation, not four
  });
  it('the turn that used the image says so; the others do not', async () => {
    await start(shot({ text: GARBLED, confidence: 84 }));
    await ask('just give the answer', { transcript: TRUE_Q }); await ask('what was the question');
    const users = hook.result.current.thread.filter((m) => m.kind === 'user');
    expect(users.map((m) => !!m.image)).toEqual([true, false]);
  });
});

describe('negative feedback on an answer built from OCR text', () => {
  it('OCR text first; "there is no choice like that" then sends the image once; nothing after that does', async () => {
    await start(shot({ text: GARBLED.replace('[E315 aed', '"<&Comp.>"'), confidence: 95 }));
    const a = await ask('just give the answer'); expect(a.useImage).toBe(false); expect(a.text).toContain('Comp');
    const b = await ask('there is no choice like that', { transcript: TRUE_Q }); expect(b.useImage).toBe(true); expect(b.shotId).toMatch(/^s\d+/);
    for (const q of ['it is wrong', 'where did this come from', 'are you sure']) expect((await ask(q)).useImage, q).toBe(false);
    expect(images()).toBe(1);
  });
  it('a negative reply right after an image answer does not spend another image', async () => {
    await start(shot({ text: '', confidence: 0 })); // image-only
    await ask('just give the answer', { transcript: TRUE_Q });
    const r = await ask('that is wrong'); expect(r.useImage).toBe(false); expect(images()).toBe(1);
  });
  it('a negative reply that is not about the screenshot (no screenshot in play) sends no image', async () => {
    await start({ text: 'Redis is an in-memory store.', source: 'selection', confidence: 90, preview: null, copyFailed: false, manual: false });
    await ask('explain this'); expect((await ask('that is wrong')).useImage).toBe(false);
  });
});

describe('what still uses the image', () => {
  it('a question about the picture itself (colour, chart, red x) always does, even after the screenshot was analysed', async () => {
    await start(shot({ text: GARBLED, confidence: 84 }));
    await ask('just give the answer', { transcript: TRUE_Q });
    expect((await ask('what colour is the mark next to option B')).useImage).toBe(true);
    expect(images()).toBe(2);
  });
  it('a screenshot with no readable text and no transcript keeps sending the image: there is nothing else to send', async () => {
    await start(shot({ text: '', confidence: 0 }));
    await ask('solve these'); expect((await ask('and the second one')).useImage).toBe(true);
  });
  it('if the model gives no transcript, a weak screenshot is not re-sent for every follow-up', async () => {
    await start(shot({ text: GARBLED, confidence: 84 }));
    await ask('just give the answer'); // no transcript came back
    for (const q of ['what was the question', 'are you sure']) expect((await ask(q)).useImage, q).toBe(false);
    expect(images()).toBe(1);
  });
});
