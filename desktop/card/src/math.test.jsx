// @vitest-environment jsdom
// The card shows plain, readable maths: no \( \), no \[ \], no $x$. And the card's waiting indicator and list numbering.
import { describe, it, expect, vi } from 'vitest';
import { cleanup, render, screen, act } from '@testing-library/react';
import { cleanMath, MATH_MARK } from './math.js';
import { toPlain } from './lib.js';
import { MarkdownAnswer, Thinking } from './Card.jsx';

vi.hoisted(() => { window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} }); });

const flat = (s) => cleanMath(s).split(MATH_MARK).join('');

describe('cleanMath', () => {
  it('turns the LP answer from the screenshot into readable text', () => {
    const raw = 'Let \\(x\\) = tables and $y$ = chairs.\n\\[ \\text{Maximize } Z = 50x + 30y \\]\n\\[ 7x + 4y \\le 200 \\]\n\\(5x + 5y \\le 400\\) or \\(x + y \\le 80\\)';
    const out = flat(raw);
    expect(out).toContain('Let x = tables and y = chairs.');
    expect(out).toContain('Maximize Z = 50x + 30y');
    expect(out).toContain('7x + 4y ≤ 200');
    expect(out).toContain('5x + 5y ≤ 400 or x + y ≤ 80');
    expect(out).not.toMatch(/\\|\$/);
  });
  it('fractions, roots, powers, subscripts, arrows', () => {
    expect(flat('\\(\\frac{a}{b}\\)')).toBe('a/b');
    expect(flat('\\(\\frac{x+1}{2}\\)')).toBe('(x + 1)/2');
    expect(flat('\\(\\sqrt{x+1} + x^2 + y^{10}\\)')).toBe('√(x + 1) + x² + y¹⁰');
    expect(flat('\\(M_1 \\to M_{2}\\)')).toBe('M₁ → M₂');
    expect(flat('\\(a \\times b \\neq c \\approx d\\)')).toBe('a × b ≠ c ≈ d');
  });
  it('steps of a calculation stay on separate lines (cases and aligned rows)', () => {
    const out = cleanMath('\\[ \\begin{cases} 7x + 4y = 200 \\\\ 5x + 5y = 400 \\end{cases} \\]');
    const lines = out.split('\n').filter((l) => l.startsWith(MATH_MARK)).map((l) => l.slice(1));
    expect(lines).toEqual(['7x + 4y = 200', '5x + 5y = 400']);
  });
  it('leaves money, code and ordinary text alone', () => {
    expect(cleanMath('Profit is Ksh $50 and $30 each.')).toBe('Profit is Ksh $50 and $30 each.');
    const code = 'Use:\n```js\nconst s = `\\(not math\\) $x$`;\n```\nDone';
    expect(cleanMath(code)).toBe(code);
    expect(cleanMath('plain text, 2*3*4')).toBe('plain text, 2*3*4');
    expect(cleanMath('')).toBe(''); expect(cleanMath(undefined)).toBe('');
  });
  it('operators get spaces, and a formula that never finished shows no raw delimiter', () => {
    expect(flat('\\(T=2,\\; S=6\\)')).toBe('T = 2, S = 6');
    expect(flat('\\(30T+40S+20C\\)')).toBe('30T + 40S + 20C');
    expect(flat('\\(2T+4S+2C \\le 92\\)')).toBe('2T + 4S + 2C ≤ 92');
    // the real card text, cut off mid-formula
    const cut = 'Optimal solution\n\\(T=2,\\; S';
    expect(flat(cut)).toBe('Optimal solution\nT = 2, S');
    expect(flat('Solution:\n\\[ T = 22, S')).toBe('Solution:\n\n\nT = 22, S\n\n');
  });
  it('copied and pasted answers are clean too', () => {
    const plain = toPlain('Constraint:\n\\[ 7x + 4y \\le 200 \\]\nSo \\(x \\ge 0\\).');
    expect(plain).toContain('  7x + 4y ≤ 200'); expect(plain).toContain('So x ≥ 0.'); expect(plain).not.toMatch(/\\|\u2063/);
  });
});

describe('answer rendering', () => {
  it('a numbered list broken by a calculation keeps counting', () => {
    const { container } = render(<MarkdownAnswer text={'1. Machine M1\n\\[ 7x + 4y \\le 200 \\]\n2. Machine M2\n\\[ 5x + 5y \\le 400 \\]\n3. Non-negativity'} />);
    const ols = [...container.querySelectorAll('ol')];
    expect(ols.map((o) => o.getAttribute('start'))).toEqual([null, '2', '3']);
    expect(container.querySelectorAll('.math').length).toBe(2);
    expect(container.querySelector('.math').textContent).toBe('7x + 4y ≤ 200');
    expect(container.textContent).not.toMatch(/\\\[|\\\(/);
  });
});

describe('line breaks the model wrote are kept', () => {
  it('one step per line stays one step per line', () => {
    const { container } = render(<MarkdownAnswer text={'Maximise 30T + 40S + 20C\nSubject to\n2T + 4S + 2C ≤ 92\n4T + 2S + 2C ≤ 116'} />);
    const p = container.querySelector('p');
    expect(p.textContent.split('\n')).toEqual(['Maximise 30T + 40S + 20C', 'Subject to', '2T + 4S + 2C ≤ 92', '4T + 2S + 2C ≤ 116']);
  });
});

describe('waiting indicator', () => {
  it('says what stage it is in, and otherwise rotates a few words', () => {
    vi.useFakeTimers();
    const { rerender } = render(<Thinking phase="reading" />);
    expect(screen.getByRole('status').textContent).toBe('Reading your screenshot');
    rerender(<Thinking phase="solving" />);
    expect(screen.getByRole('status').textContent).toBe('Working it out');
    rerender(<Thinking />);
    expect(screen.getByRole('status').textContent).toBe('Thinking');
    act(() => { vi.advanceTimersByTime(2300); });
    expect(screen.getByRole('status').textContent).toBe('Contemplating');
    vi.useRealTimers();
  });
});

describe('waiting indicator while in line', () => {
  it('says how long when it is more than a moment', () => {
    cleanup();
    const { rerender } = render(<Thinking phase="queued" wait={12} />);
    expect(screen.getByRole('status').textContent).toBe('In line, about 12s');
    rerender(<Thinking phase="queued" wait={1} />);
    expect(screen.getByRole('status').textContent).toBe('In line');
  });
});
