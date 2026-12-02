// @vitest-environment jsdom
// The user picks a highlight or screenshot from the list ("2/3" chip) instead of the card choosing.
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
const ev = (o) => ({ text: '', source: 'selection', confidence: 90, preview: null, copyFailed: false, manual: false, shotId: (o && o.source === 'screen') ? `shot${++shotN}` : null, ...o });
const REDIS = 'Redis is an in-memory data store used for caching, queues and sessions.';
const PG = 'Postgres is a relational database with strong SQL support and transactions.';
async function start() { install(); vi.resetModules(); const { useCard } = await import('./useCard.js'); hook = renderHook(() => useCard()); await act(async () => {}); }
const send = async (c) => { await act(async () => { handlers.ctx(c); }); };
const pick = async (i) => { await act(async () => { hook.result.current.activateSelection(hook.result.current.selections[i].id); }); };
const ask = async (q) => {
  await act(async () => { hook.result.current.ask(q); }); const r = acts[acts.length - 1];
  const before = acts.length;
  await act(async () => { if (r) { handlers['act:event']({ id: r.id, type: 'delta', t: 'answer' }); handlers['act:event']({ id: r.id, type: 'done', remaining: {}, tier: 'free' }); } });
  return r;
};

describe('picking a text highlight yourself', () => {
  it('the picked highlight answers pronouns and bare requests; unrelated and fragment messages leave it out', async () => {
    await start(); await send(ev({ text: REDIS })); await send(ev({ text: PG }));
    await pick(0); // back to Redis
    expect((await ask('explain this simply')).text).toBe(REDIS);
    expect((await ask('just give the answer')).text).toBe(REDIS);
    const r = await ask('give me hello world in c#'); expect(r.text).toBe('');
    const f = await ask('what of python'); expect(f.text).toBe(''); expect(f.history.length).toBeGreaterThan(0);
    await pick(1); // now Postgres
    expect((await ask('explain this simply')).text).toBe(PG);
  });
});

describe('picking a screenshot yourself', () => {
  it('an older screenshot is still analysed with its OWN image, not the newest one', async () => {
    await start(); await send(ev({ source: 'screen', text: '', confidence: 0, preview: 'data:x' }));
    await send(ev({ text: PG })); await send(ev({ source: 'screen', text: '', confidence: 0, preview: 'data:y' }));
    const shotIds = hook.result.current.selections.filter((s) => s.source === 'screen').map((s) => s.id);
    await pick(0); const r = await ask('solve these');
    expect(r.useImage).toBe(true); expect(r.shotId).toBe('shot1'); // the first screenshot's id, not shot2
    await pick(2); const r2 = await ask('solve these'); expect(r2.shotId).toBe('shot2'); expect(shotIds).toHaveLength(2);
  });
  it('a screenshot whose image main.js no longer holds is answered honestly, with no server call', async () => {
    await start(); await send(ev({ source: 'screen', text: '', confidence: 0, preview: 'data:x', shotId: null })); // no id: main could not keep it
    await send(ev({ text: PG }));
    await pick(0);
    expect(hook.result.current.notice.text).toMatch(/not available any more/);
    await ask('solve these');
    expect(acts.length).toBe(0);
    const last = hook.result.current.thread[hook.result.current.thread.length - 1];
    expect(last.text).toMatch(/no readable text/); expect(last.text).toMatch(/Ctrl\+Shift\+S/);
  });
  it('the live screenshot, picked back from the list, still sends its image', async () => {
    await start(); await send(ev({ text: REDIS }));
    await send(ev({ source: 'screen', text: '', confidence: 0, preview: 'data:x' })); // live screenshot (list: REDIS, shot)
    await pick(0); await ask('explain this');            // Redis picked, answered
    await pick(1); const r = await ask('solve these');
    expect(r.useImage).toBe(true);
  });
  it('an older screenshot with readable text is sent as text', async () => {
    await start(); const T = 'Question 1. Explain TCP versus UDP in detail. Question 2. What is DNS?';
    await send(ev({ source: 'screen', text: T, confidence: 95, preview: 'data:x' })); await send(ev({ text: REDIS }));
    await pick(0); const r = await ask('solve these'); expect(r.text).toBe(T); expect(r.useImage).toBe(false);
  });
});
