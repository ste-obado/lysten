// @vitest-environment jsdom
// When the AI is too busy: the card shows it is in line, and asks again once on its own.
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

const ask = async (q) => { await act(async () => { hook.result.current.ask(q); }); return acts[acts.length - 1]; };
const err = (r, extra = {}) => act(async () => { handlers['act:event']({ id: r.id, type: 'error', message: 'Lysten is handling a lot of requests right now.', kind: 'rate', ...extra }); });
const userTurns = () => hook.result.current.thread.filter((m) => m.kind === 'user').length;

describe('waiting in line', () => {
  it('shows that you are in line, and how long', async () => {
    await start(shot({ text: CLEAN, confidence: 96 }));
    const r = await ask('explain it');
    await act(async () => { handlers['act:event']({ id: r.id, type: 'queued', wait: 12, position: 2 }); });
    const m = hook.result.current.thread.filter((x) => x.kind !== 'user').pop();
    expect(m.phase).toBe('queued'); expect(m.wait).toBe(12);
  });
});

describe('a busy AI', () => {
  it('asks again once after a few seconds, and says so', async () => {
    await start(shot({ text: CLEAN, confidence: 96 }));
    const r = await ask('just give the answer');
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    await err(r);
    expect(hook.result.current.notice.text).toMatch(/In line, retrying/);
    expect(userTurns()).toBe(0); // the failed attempt left nothing behind
    expect(acts.length).toBe(1);
    await act(async () => { vi.advanceTimersByTime(4000); });
    expect(acts.length).toBe(1); // not yet
    await act(async () => { vi.advanceTimersByTime(1500); });
    vi.useRealTimers();
    expect(acts.length).toBe(2);
    expect(acts[1].instruction).toBe('just give the answer'); expect(acts[1].source).toBe(acts[0].source);
    expect(userTurns()).toBe(1);
  });
  it('only once: a second busy error is shown to the user', async () => {
    await start(shot({ text: CLEAN, confidence: 96 }));
    const r = await ask('explain');
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    await err(r);
    await act(async () => { vi.advanceTimersByTime(5100); });
    vi.useRealTimers();
    const r2 = acts[1];
    await err(r2);
    expect(acts.length).toBe(2);
    expect(hook.result.current.notice).toMatchObject({ kind: 'error' });
  });
  it('does not retry when the user started something else in the meantime', async () => {
    await start(shot({ text: CLEAN, confidence: 96 }));
    const r = await ask('explain');
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    await err(r);
    await act(async () => { hook.result.current.ask('something else'); });
    const n = acts.length;
    await act(async () => { vi.advanceTimersByTime(6000); });
    vi.useRealTimers();
    expect(acts.length).toBe(n);
  });
  it('does not retry other errors, or an answer that already started', async () => {
    await start(shot({ text: CLEAN, confidence: 96 }));
    let r = await ask('explain');
    await err(r, { kind: 'free_pool', message: 'The free plan is full for today.' });
    expect(hook.result.current.notice).toMatchObject({ kind: 'error', text: 'The free plan is full for today.' });
    r = await ask('and again');
    await act(async () => { handlers['act:event']({ id: r.id, type: 'delta', t: 'half an answer' }); });
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    await err(r);
    await act(async () => { vi.advanceTimersByTime(6000); });
    vi.useRealTimers();
    expect(acts.length).toBe(2);
  });
});
