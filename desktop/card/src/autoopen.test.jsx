// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act, cleanup } from '@testing-library/react';

const handlers = {}; let acts;
function install(saved) {
  acts = [];
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  window.ResizeObserver = class { observe() {} disconnect() {} };
  window.HTMLElement.prototype.scrollTo = () => {};
  const ok = (v) => vi.fn(async () => v);
  window.lysten = {
    on: (ch, cb) => { handlers[ch] = cb; },
    settings: { get: vi.fn(async () => ({ theme: 'system', textSize: 'md', lang: 'English', ...saved })), set: vi.fn(async () => {}) },
    authState: ok({ loggedIn: true }), me: ok({ ok: true, data: { remaining: {}, tier: 'free' } }),
    custom: { list: ok([]), remove: ok([]) }, chats: { list: ok([]), save: ok(true), get: ok(null) }, history: { add: ok(true) },
    act: vi.fn(async (r) => { acts.push(r); return { ok: true }; }), cancel: ok(true), resize: ok(true),
    docSave: ok({ ok: true }), docShow: ok(true), hide: ok(true), openPanel: ok(true), copy: ok(true),
  };
}
async function mount(saved) {
  install(saved); vi.resetModules(); cleanup();
  const { default: Card } = await import('./Card.jsx');
  render(<Card />); await act(async () => {});
}
const ctx = (o) => ({ text: '', source: 'selection', confidence: 0, preview: null, copyFailed: false, manual: false, ...o });
const open = () => !!document.getElementById('actions-body');

describe('actions open by themselves after a highlight or screenshot', () => {
  it('opens for highlighted text when the user never chose otherwise', async () => {
    await mount({});
    await act(async () => { handlers.ctx(ctx({ text: 'Explain photosynthesis please' })); });
    expect(open()).toBe(true);
  });
  it('opens for a screenshot', async () => {
    await mount({});
    await act(async () => { handlers.ctx(ctx({ source: 'screen', shotId: 'a1' })); });
    expect(open()).toBe(true);
  });
  it('stays closed when the user turned it off in Settings', async () => {
    await mount({ actionsCollapsed: true });
    await act(async () => { handlers.ctx(ctx({ text: 'Explain photosynthesis please' })); });
    expect(open()).toBe(false);
  });
  it('does not open for an empty card', async () => {
    await mount({});
    await act(async () => { handlers.ctx(ctx({ source: 'typed', copyFailed: true })); });
    expect(open()).toBe(false);
  });
});
