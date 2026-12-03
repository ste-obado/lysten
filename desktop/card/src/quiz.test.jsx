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
const ev = (o) => ({ text: '', source: 'screen', confidence: 92, preview: 'data:x', copyFailed: false, manual: false, shotId: `shot${++shotN}`, ...o });
const Q6 = 'Question 6 Which is the correct way to add a phone number with hCard? A. <span class="tel">0759 172 451</span> B. <tel>0759 172 451</tel> C. <p class="phone">0759 172 451</p>';
const Q13 = 'Question 13 Why should you avoid deprecated tags like <b>, <center> and <font>? A. They are reserved for future use B. They add unnecessary complexity C. Use CSS for styling to keep structure and presentation separate';
const ask = async (q, ans = 'It is C.') => {
  await act(async () => { hook.result.current.ask(q); }); const r = acts[acts.length - 1];
  await act(async () => { handlers['act:event']({ id: r.id, type: 'delta', t: ans }); handlers['act:event']({ id: r.id, type: 'done', remaining: {}, tier: 'free' }); });
  return r;
};
const SAME = ['are the options right', 'what is the anser then', 'it is wrong', 'are you sure', 'what is the question saying', 'give exact question,,, follow orders',
  'just give me the answer', 'just give the answer', 'answer', 'tell me the answer', 'which one is correct', 'is it B', 'what are the options', 'read the question again'];
describe('quiz: several question screenshots, working on one', () => {
  it('every doubt, check or re-read message stays on the question being discussed (never jumps to another)', async () => {
    install(); vi.resetModules(); const { useCard } = await import('./useCard.js');
    hook = renderHook(() => useCard()); await act(async () => {});
    await act(async () => { handlers.ctx(ev({ text: Q6 })); }); await act(async () => { handlers.ctx(ev({ text: Q13 })); });
    for (const q of SAME) { const r = await ask(q); expect(r.text, q).toContain('Question 13'); expect(r.text, q).not.toContain('Question 6'); }
  });
  it('unrelated requests still leave the question out', async () => {
    install(); vi.resetModules(); const { useCard } = await import('./useCard.js');
    hook = renderHook(() => useCard()); await act(async () => {});
    await act(async () => { handlers.ctx(ev({ text: Q13 })); }); await ask('just give the answer');
    for (const q of ['give me hello world in c#', 'what of python', 'programme in c# with a loop and user input']) { const r = await ask(q); expect(r.text, q).toBe(''); expect(r.history.length, q).toBeGreaterThan(0); }
  });
  it('an earlier question goes back to the model with its highlight, so a later message that does not attach it still has the question', async () => {
    install(); vi.resetModules(); const { useCard } = await import('./useCard.js');
    hook = renderHook(() => useCard()); await act(async () => {});
    await act(async () => { handlers.ctx(ev({ text: Q13 })); }); await ask('just give the answer');
    const r = await ask('what of python');
    expect(r.history[0].content).toContain('Question 13'); expect(r.history[0].content).toContain('just give the answer');
  });
});

const Q6B = 'Question 6 Which of these correctly displays "<&Comp.>" with a trademark sign in HTML? &quot;&lt;&amp;Comp.&gt;&quot;&trade; "<&Comp.>" &#91;E315&#32;aed';
const Q13B = "Question 13 What is the primary reason for avoiding deprecated tags like <b>, <center>, and <font> in modern HTML? They are reserved for future use in HTML. They add unnecessary complexity to web design. They only work in older versions of browsers. It's best to use CSS for styling to keep the structure and presentation separate.";
describe('quiz: quoting the AI answer back, and naming a question by its number', () => {
  const setup = async () => {
    install(); vi.resetModules(); const { useCard } = await import('./useCard.js');
    hook = renderHook(() => useCard()); await act(async () => {});
    await act(async () => { handlers.ctx(ev({ text: Q6B })); }); await ask('just give the answer');
    await act(async () => { handlers.ctx(ev({ text: Q13B })); });
  };
  const which = (r) => (r.text.includes('Question 13') ? 'Q13' : r.text.includes('Question 6') ? 'Q6' : 'none');
  it('pasting a wrong answer back stays on the question being worked on, even when another question contains those words', async () => {
    await setup(); await ask('just give the answer', '[E315 aed');
    for (const q of ['it gave me this answer [E315 aed', 'what do you mean', 'you are wrong', 'there is no choice like that']) expect(which(await ask(q)), q).toBe('Q13');
  });
  it('"question 6" goes to the highlight that starts with Question 6, stays there, and "question 13" goes back', async () => {
    await setup();
    expect(which(await ask('go back to question 6'))).toBe('Q6');
    expect(which(await ask('are you sure'))).toBe('Q6');
    expect(which(await ask('what about question 13'))).toBe('Q13');
    expect(which(await ask('are you sure'))).toBe('Q13');
  });
});

