// @vitest-environment jsdom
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
  hook = renderHook(() => useCard()); await act(async () => {}); if (ctx) await act(async () => { handlers.ctx(ctx); });
}
const ask = async (q, ans = 'answer') => {
  await act(async () => { hook.result.current.ask(q); }); const r = acts[acts.length - 1];
  await act(async () => { handlers['act:event']({ id: r.id, type: 'delta', t: ans }); handlers['act:event']({ id: r.id, type: 'done', remaining: {}, tier: 'free' }); });
  return r;
};
const fill = async () => { for (let i = 1; i <= 8; i++) await ask(i === 8 ? 'hello world in c#' : `topic question ${i}`, i === 8 ? 'Console.WriteLine("Hello")' : `answer ${i}`); };
const show = (r) => `history=${r.history.length} img=${r.useImage} textLen=${r.text.length}`;

const CASES = [
  ['text highlight', () => shot({ text: 'Redis is an in-memory data store used for caching and queues.', source: 'selection' }), ['explain this in more detail', 'how long does redis keep keys', 'what of python']],
  ['screenshot', () => shot({ text: '', confidence: 0 }), ['explain question 5 in more detail', 'what about the chart', 'what of python']],
  ['clear OCR screenshot', () => shot({ text: 'Question 1. Explain the difference between TCP and UDP in detail. Question 2. What is DNS?', confidence: 95 }), ['explain question 2 in more detail', 'what of python']],
];
describe('first message after rollover', () => {
  for (const [name, mk, qs] of CASES) for (const q of qs) it(`${name}: ${q}`, async () => {
    await start(mk()); await fill(); const r = await ask(q); console.log('FIRST', name.padEnd(22), q.padEnd(40), show(r));
    expect(r.history.length, `${name}: ${q}`).toBeGreaterThan(0);
  });
});

describe('other rollover paths', () => {
  it('full chat, then a NEW highlight: linked chat keeps the carry and both highlights', async () => {
    await start(shot({ text: 'Redis is an in-memory data store used for caching and queues.', source: 'selection' })); await fill();
    await act(async () => { handlers.ctx(shot({ text: 'Postgres is a relational database with strong SQL support.', source: 'selection' })); });
    expect(hook.result.current.selections).toHaveLength(2);
    const r = await ask('how is this different from the previous one');
    console.log('NEWHL', show(r), r.text.includes('Redis') && r.text.includes('Postgres'));
    expect(r.history.length).toBeGreaterThan(0); expect(r.text).toContain('Redis'); expect(r.text).toContain('Postgres');
    const r2 = await ask('what of python'); expect(r2.history.length).toBeGreaterThan(0);
  });
  it('second message in a linked chat still follows the conversation', async () => {
    await start(shot({ text: '', confidence: 0 })); await fill();
    await ask('explain question 5 in more detail');
    const r = await ask('programme in c# with a loop and user input'); expect(r.history.length).toBeGreaterThan(0); expect(r.useImage).toBe(false);
  });
  it('idle for 10+ minutes: a fresh chat, and a question about the highlight on the card still works', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    await start(shot({ text: '', confidence: 0 })); await ask('solve these');
    vi.setSystemTime(Date.now() + 11 * 60 * 1000);
    const r = await ask('what about question 3'); console.log('IDLE', show(r));
    expect(r.useImage).toBe(true);
    const r2 = await ask('what of python'); expect(r2.history.length).toBeGreaterThan(0);
    vi.useRealTimers();
  });
});
