// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act, fireEvent, cleanup, within } from '@testing-library/react';

const handlers = {}; let acts; let settings;
function install() {
  acts = []; settings = {};
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  window.ResizeObserver = class { observe() {} disconnect() {} };
  window.HTMLElement.prototype.scrollTo = () => {};
  const ok = (v) => vi.fn(async () => v);
  window.confirm = vi.fn(() => true);
  Object.assign(navigator, { clipboard: { writeText: vi.fn(async () => {}) } });
  window.lysten = {
    on: (ch, cb) => { handlers[ch] = cb; },
    settings: { get: vi.fn(async () => ({ theme: 'system', textSize: 'md', lang: 'English', displayName: 'Steve', actionsCollapsed: false, ...settings })), set: vi.fn(async (p) => { Object.assign(settings, p); }) },
    authState: ok({ loggedIn: true }), me: ok({ ok: true, data: { remaining: {}, tier: 'free' } }),
    custom: { list: ok([{ id: 'c1', name: 'My custom action', prompt: 'do it' }]), remove: ok([]) }, chats: { list: ok([]), save: ok(true), get: ok(null) }, history: { add: ok(true) },
    act: vi.fn(async (r) => { acts.push(r); return { ok: true }; }), cancel: ok(true), resize: ok(true),
    docSave: ok({ ok: true, path: 'x.pdf' }), docShow: ok(true), hide: ok(true), openPanel: ok(true), copy: ok(true),
  };
}
const ev = (text) => ({ text, source: 'selection', confidence: 0, preview: null, copyFailed: false, manual: false });
let Card;
async function mount() {
  install(); vi.resetModules(); cleanup();
  ({ default: Card } = await import('./Card.jsx'));
  render(<Card />);
  await act(async () => {});
}
const send = async (text) => { await act(async () => { handlers.ctx(ev(text)); }); };
const type = async (q) => { const box = screen.getByLabelText('Your question'); fireEvent.change(box, { target: { value: q } }); await act(async () => { fireEvent.keyDown(box, { key: 'Enter' }); }); };
const reply = async (text) => { const id = acts[acts.length - 1].id; await act(async () => { handlers['act:event']({ id, type: 'delta', t: text }); handlers['act:event']({ id, type: 'done', remaining: {}, tier: 'free' }); }); };

describe('the card', () => {
  beforeEach(mount);

  it('lists every highlight and lets you pick an earlier one', async () => {
    await send('SELECT * FROM users;'); await send('Groq is an inference API.');
    const count = screen.getByLabelText('Everything you highlighted in this chat');
    expect(count.textContent).toBe('2/2');
    fireEvent.click(count);
    const items = screen.getAllByRole('option');
    expect(items).toHaveLength(2); expect(items[0].textContent).toContain('Groq'); expect(items[1].textContent).toContain('SELECT');
    await act(async () => { fireEvent.click(items[1]); });
    expect(screen.queryAllByRole('option')).toHaveLength(0); // the panel closes
    expect(document.querySelector('.ctx .hl').textContent).toContain('SELECT');
    expect(screen.getByLabelText('Everything you highlighted in this chat').textContent).toBe('1/2');
  });

  it('shows no counter for a single highlight', async () => {
    await send('only one');
    expect(screen.queryByLabelText('Everything you highlighted in this chat')).toBeNull();
  });

  it('answers "what did I highlight" on the spot', async () => {
    await send('first text about databases'); await send('second text about groq');
    await type('what did I highlight before this?');
    expect(acts).toHaveLength(0);
    expect(document.querySelector('.answer').textContent).toContain('first text about databases');
  });

  it('renders tables and gives code blocks a Copy button', async () => {
    await send('make a table');
    await type('show me a table and code');
    await reply('| Name | Type |\n|---|---|\n| id | int |\n\n```js\nconst a = 1;\n```');
    const table = document.querySelector('.markdown table');
    expect(table).not.toBeNull(); expect(table.querySelectorAll('th')).toHaveLength(2); expect(table.querySelectorAll('td')).toHaveLength(2);
    const copy = screen.getByLabelText('Copy code');
    await act(async () => { fireEvent.click(copy); });
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith('const a = 1;');
    expect(copy.textContent).toBe('Copied ✓');
  });

  it('shows the question in full (no 3-line cut)', async () => {
    await send('x');
    const long = 'line one of my question\nline two\nline three\nline four\nline five';
    await type(long);
    const bubble = document.querySelector('.bubble');
    expect(bubble.textContent).toBe(long);
    expect(getComputedStyle(bubble).webkitLineClamp || '').not.toBe('3');
  });

  it('puts your own actions first and lets you remove and restore built-in ones', async () => {
    await send('some text');
    const titles = [...document.querySelectorAll('.gtitle')].map((n) => n.textContent);
    expect(titles).toEqual(['Your actions', 'Built-in actions']);
    expect(screen.getByText('My custom action')).toBeTruthy();
    fireEvent.click(screen.getByText('Edit'));
    await act(async () => { fireEvent.click(screen.getByLabelText('Remove Summarize')); });
    expect(settings.hiddenActions).toEqual(['summarize']);
    const strip = () => within(document.querySelector('.actions'));
    expect(strip().queryByText('Summarize')).toBeNull();
    expect(screen.getByText('1 built-in action hidden')).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByText('Restore defaults')); });
    expect(settings.hiddenActions).toEqual([]);
    expect(strip().getByText('Summarize')).toBeTruthy();
  });

  it('deleting your own action asks first', async () => {
    await send('some text'); fireEvent.click(screen.getByText('Edit'));
    await act(async () => { fireEvent.click(screen.getByLabelText('Remove My custom action')); });
    expect(window.confirm).toHaveBeenCalled(); expect(window.lysten.custom.remove).toHaveBeenCalledWith('c1');
  });
});

describe('a screenshot', () => {
  beforeEach(mount);
  it('shows your own actions as well as the built-in ones, and running one sends the image', async () => {
    await act(async () => { handlers.ctx({ text: '', source: 'screen', confidence: 0, preview: 'data:x', shotId: 's9', copyFailed: false, manual: false }); });
    const titles = [...document.querySelectorAll('.gtitle')].map((n) => n.textContent);
    expect(titles).toEqual(['Your actions', 'Built-in actions']);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'My custom action' })); });
    const r = acts[acts.length - 1];
    expect(r.action).toBe('chat'); expect(r.useImage).toBe(true); expect(r.instruction).toBe('do it');
  });
});

