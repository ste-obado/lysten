// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, act, cleanup } from '@testing-library/react';

afterEach(cleanup);
import { createRequire } from 'node:module';
const { legalUrl } = createRequire(import.meta.url)('../../lib/legal.js');

function install(openLegal) {
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  window.ResizeObserver = class { observe() {} disconnect() {} };
  const ok = (v) => vi.fn(async () => v);
  window.lysten = { on() {}, settings: { get: ok({ theme: 'system', textSize: 'md', lang: 'English' }), set: ok({}) },
    authState: ok({ loggedIn: true }), me: ok({ ok: true, data: { remaining: {}, tier: 'free' } }), custom: { list: ok([]) },
    chats: { list: ok([]), save: ok(true), get: ok(null) }, history: { add: ok(true) }, act: ok({ ok: true }), cancel: ok(true),
    resize: ok(true), hide: ok(true), openLegal };
}
async function mount(openLegal) {
  install(openLegal); vi.resetModules();
  const { default: Card } = await import('./Card.jsx');
  render(<Card />); await act(async () => {});
}

describe('beta tag and policy links in the chat card', () => {
  it('shows a Beta tag in the header and the beta note on the welcome screen', async () => {
    await mount(vi.fn(async () => true));
    expect(screen.getAllByText('Beta').length).toBeGreaterThan(0);
    expect(screen.getByText(/still in testing/i)).toBeTruthy();
    expect(screen.getByText(/not as capable as ChatGPT or Claude/i)).toBeTruthy();
  });
  it('the footer Policy link and the note links open the privacy page and the terms', async () => {
    const open = vi.fn(async () => true); await mount(open);
    await act(async () => { fireEvent.click(screen.getByText('Policy')); });
    await act(async () => { fireEvent.click(screen.getByText('Terms')); });
    expect(open.mock.calls.map((c) => c[0])).toEqual(['privacy', 'terms']);
  });
  it('says so when the website address is not set up', async () => {
    await mount(vi.fn(async () => false));
    await act(async () => { fireEvent.click(screen.getByText('Policy')); });
    expect(screen.getByText(/not set up yet/i)).toBeTruthy();
  });
});

describe('legalUrl', () => {
  it('builds the page address from the site address', () => {
    expect(legalUrl('https://lysten.app', 'privacy')).toBe('https://lysten.app/privacy.html');
    expect(legalUrl('https://lysten.app/', 'terms')).toBe('https://lysten.app/terms.html');
    expect(legalUrl('https://user.github.io/lysten', 'privacy')).toBe('https://user.github.io/lysten/privacy.html');
  });
  it('refuses a missing, non-https or odd address', () => {
    for (const bad of ['', undefined, 'lysten.app', 'http://lysten.app', 'javascript:alert(1)', 'file:///etc/passwd']) expect(legalUrl(bad, 'privacy'), String(bad)).toBe('');
    expect(legalUrl('http://localhost:8080', 'terms')).toBe('http://localhost:8080/terms.html');
  });
  it('only ever opens the two policy pages, and drops credentials, query and fragment', () => {
    expect(legalUrl('https://lysten.app', '../../evil')).toBe('https://lysten.app/privacy.html');
    expect(legalUrl('https://a:b@lysten.app/x?q=1#h', 'terms')).toBe('https://lysten.app/x/terms.html');
  });
});
