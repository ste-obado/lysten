// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';

const handlers = {};
let acts, docSaves;
function installLysten() {
  acts = []; docSaves = [];
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  window.ResizeObserver = class { observe() {} disconnect() {} };
  const ok = (v) => vi.fn(async () => v);
  window.lysten = {
    on: (ch, cb) => { handlers[ch] = cb; },
    settings: { get: ok({ theme: 'system', textSize: 'md', lang: 'English', displayName: 'Steve' }), set: ok({}) },
    authState: ok({ loggedIn: true }), me: ok({ ok: true, data: { remaining: {}, tier: 'free' } }),
    custom: { list: ok([]) }, chats: { list: ok([]), save: ok(true), get: ok(null) }, history: { add: ok(true) },
    act: vi.fn(async (r) => { acts.push(r); return { ok: true }; }), cancel: ok(true), resize: ok(true),
    docSave: vi.fn(async (r) => { docSaves.push(r); return { ok: true, path: 'C:/x/y.pdf' }; }), docShow: ok(true), hide: ok(true),
  };
}
const ctxEv = (over) => ({ text: '', source: 'screen', confidence: 90, preview: 'data:x', copyFailed: false, manual: false, ...over });
const LONG_OCR = 'Question 1. Explain the difference between TCP and UDP in detail. Question 2. What is DNS?';

let hook;
async function setup(ctx) {
  installLysten();
  vi.resetModules();
  const { useCard } = await import('./useCard.js');
  hook = renderHook(() => useCard());
  await act(async () => {});
  await act(async () => { handlers.ctx(ctx); });
  return hook;
}
const ask = async (q) => { await act(async () => { hook.result.current.ask(q); }); return acts[acts.length - 1]; };
const finish = async (id, text) => { await act(async () => { handlers['act:event']({ id, type: 'delta', t: text }); handlers['act:event']({ id, type: 'done', remaining: {}, tier: 'free' }); }); };

describe('typed questions', () => {
  it('screenshot with clear OCR: uses the free OCR text, no image', async () => {
    await setup(ctxEv({ text: LONG_OCR, confidence: 92 }));
    const r = await ask('explain step by step, answers only');
    expect(r.useImage).toBe(false); expect(r.source).toBe('screen_ocr'); expect(r.text).toBe(LONG_OCR); expect(r.instruction).toBe('explain step by step, answers only');
  });
  it('screenshot with weak OCR: sends the image', async () => {
    await setup(ctxEv({ text: LONG_OCR, confidence: 41 }));
    const r = await ask('answers only'); expect(r.useImage).toBe(true); expect(r.source).toBe('screen_visual');
  });
  it('screenshot with almost no OCR text: sends the image', async () => {
    await setup(ctxEv({ text: 'a b', confidence: 0 }));
    expect((await ask('solve these')).useImage).toBe(true);
  });
  it('question about the picture itself: sends the image even when OCR is clear', async () => {
    await setup(ctxEv({ text: LONG_OCR, confidence: 95 }));
    expect((await ask('what does this chart show')).useImage).toBe(true);
  });
  it('highlighted text: unchanged (text context, no image)', async () => {
    await setup(ctxEv({ text: LONG_OCR, source: 'selection' }));
    const r = await ask('explain simply'); expect(r.useImage).toBe(false); expect(r.source).toBe('selection'); expect(r.text).toBe(LONG_OCR);
  });
});

describe('pasted text in the question box', () => {
  it('long paste is NOT cut at 500 characters and keeps its line breaks', async () => {
    await setup(ctxEv({ text: 'selected text that should not be mixed in', source: 'selection' }));
    const paste = Array.from({ length: 30 }, (_, i) => `${i + 1}. Explain concept number ${i + 1} in two sentences.`).join('\n');
    expect(paste.length).toBeGreaterThan(900);
    const r = await ask(paste);
    expect(r.text).toBe(paste); expect(r.text).toContain('\n'); expect(r.source).toBe('typed'); expect(r.useImage).toBe(false);
    expect(r.instruction.length).toBeLessThan(300); expect(r.instruction).toMatch(/pasted/i);
    const bubble = hook.result.current.thread.find((m) => m.kind === 'user');
    expect(bubble.text.length).toBeLessThanOrEqual(120); // the chat bubble is not flooded
  });
  it('long paste over a screenshot uses the pasted text, not the image', async () => {
    await setup(ctxEv({ text: 'x', confidence: 10 }));
    const r = await ask('word '.repeat(150)); expect(r.useImage).toBe(false); expect(r.source).toBe('typed');
  });
  it('very long paste is capped at 6000 characters and says so', async () => {
    await setup(ctxEv({ source: 'selection', text: 'hi' }));
    const r = await ask('abcde '.repeat(1500));
    expect(r.text.length).toBe(6000);
    expect(hook.result.current.notice.text).toMatch(/first 6000/);
  });
  it('a normal short question is untouched', async () => {
    await setup(ctxEv({ source: 'selection', text: 'hi there' }));
    const r = await ask('what does this mean?'); expect(r.instruction).toBe('what does this mean?'); expect(r.text).toBe('hi there');
  });
});

describe('asking for a file', () => {
  it('"give me a pdf" opens Save as PDF when the answer is done', async () => {
    await setup(ctxEv({ source: 'selection', text: LONG_OCR }));
    const r = await ask('explain step by step and give me a pdf');
    expect(docSaves.length).toBe(0);
    await finish(r.id, 'Step 1: TCP is reliable.\nStep 2: UDP is fast.');
    expect(docSaves).toEqual([{ format: 'pdf', text: 'Step 1: TCP is reliable.\nStep 2: UDP is fast.' }]);
  });
  it('a plain question never opens Save', async () => {
    await setup(ctxEv({ source: 'selection', text: LONG_OCR }));
    const r = await ask('what is a pdf'); await finish(r.id, 'A document format.'); expect(docSaves.length).toBe(0);
  });
});
