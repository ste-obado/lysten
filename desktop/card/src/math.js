// Models write maths as LaTeX ( \( x \), \[ ... \], $x$ ). The card shows plain text, so turn it into something a person can read:
// 7x + 4y ≤ 200, x², a/b, √(x), M₁. Display maths (\[ ... \]) becomes its own block, marked with MATH_MARK so the card can set it apart.
export const MATH_MARK = '\u2063';

const SYMBOLS = {
  le: '≤', leq: '≤', ge: '≥', geq: '≥', ne: '≠', neq: '≠', approx: '≈', equiv: '≡', times: '×', cdot: '·', div: '÷', pm: '±', mp: '∓',
  to: '→', rightarrow: '→', leftarrow: '←', Rightarrow: '⇒', implies: '⇒', Leftrightarrow: '⇔', iff: '⇔', infty: '∞', sum: 'Σ', prod: '∏', int: '∫',
  partial: '∂', Delta: 'Δ', delta: 'δ', alpha: 'α', beta: 'β', gamma: 'γ', theta: 'θ', lambda: 'λ', mu: 'μ', pi: 'π', sigma: 'σ', Sigma: 'Σ', omega: 'ω', epsilon: 'ε',
  in: '∈', notin: '∉', subset: '⊂', cup: '∪', cap: '∩', forall: '∀', exists: '∃', ldots: '…', dots: '…', cdots: '…', degree: '°', angle: '∠', perp: '⊥', circ: '∘', mid: '|',
  quad: ' ', qquad: '  ',
};
const SUP = { 0: '⁰', 1: '¹', 2: '²', 3: '³', 4: '⁴', 5: '⁵', 6: '⁶', 7: '⁷', 8: '⁸', 9: '⁹', '+': '⁺', '-': '⁻', n: 'ⁿ', i: 'ⁱ' };
const SUB = { 0: '₀', 1: '₁', 2: '₂', 3: '₃', 4: '₄', 5: '₅', 6: '₆', 7: '₇', 8: '₈', 9: '₉', '+': '₊', '-': '₋', a: 'ₐ', e: 'ₑ', i: 'ᵢ', j: 'ⱼ', n: 'ₙ', x: 'ₓ' };
const map = (table, s) => (s.length && [...s].every((c) => table[c]) ? [...s].map((c) => table[c]).join('') : null);
const wrap = (x) => { const t = x.trim(); return /^[\w.]+$/.test(t) ? t : `(${t})`; };

function tex(src) {
  let t = src;
  t = t.replace(/\\begin\{[a-z*]+\}(\{[^}]*\})?/g, '').replace(/\\end\{[a-z*]+\}/g, '');
  t = t.replace(/\\\\\s*/g, '\n'); // row breaks of cases / aligned
  t = t.replace(/\\(?:text|textbf|textit|mathrm|mathbf|operatorname|mbox)\{([^{}]*)\}/g, '$1');
  for (let i = 0; i < 3; i++) t = t.replace(/\\[dt]?frac\{([^{}]*)\}\{([^{}]*)\}/g, (_, a, b) => `${wrap(a)}/${wrap(b)}`);
  t = t.replace(/\\sqrt\{([^{}]*)\}/g, '√($1)').replace(/\\sqrt\s*(\w)/g, '√$1');
  t = t.replace(/\\(?:left|right)\b/g, '');
  t = t.replace(/\\([%$&#_{}])/g, '$1').replace(/\\[,;:!]/g, ' ');
  t = t.replace(/\\([A-Za-z]+)/g, (_, name) => (name in SYMBOLS ? SYMBOLS[name] : name)); // unknown commands: keep the word, drop the backslash
  t = t.replace(/\^\{([^{}]*)\}/g, (_, x) => map(SUP, x) || (x.length === 1 ? `^${x}` : `^(${x})`));
  t = t.replace(/\^([0-9A-Za-z+-])/g, (_, x) => map(SUP, x) || `^${x}`);
  t = t.replace(/_\{([^{}]*)\}/g, (_, x) => map(SUB, x) || (/^\w+$/.test(x) ? `_${x}` : `_(${x})`));
  t = t.replace(/_([0-9a-z])/g, (_, x) => map(SUB, x) || `_${x}`);
  t = t.replace(/&/g, ' ').replace(/[{}]/g, '');
  // Readable spacing: T=22 -> T = 22, 2T+4S -> 2T + 4S, a<=b -> a ≤ b
  t = t.replace(/[ \t]*(=|≤|≥|≠|≈|→|⇒|⇔|×)[ \t]*/g, ' $1 ')
    .replace(/(?<=[\w)²³.])[ \t]*\+[ \t]*(?=[\w(√])/g, ' + ')
    .replace(/(?<=[\w)])[ \t]+-[ \t]+(?=[\w(])/g, ' - ');
  return t.replace(/[ \t]{2,}/g, ' ').replace(/ *\n */g, '\n').trim();
}
const block = (m) => `\n\n${tex(m).split('\n').map((l) => MATH_MARK + l).join('\n')}\n\n`;

function convert(s) {
  return s
    .replace(/\\\[([\s\S]*?)\\\]/g, (_, m) => block(m))
    .replace(/\$\$([\s\S]*?)\$\$/g, (_, m) => block(m))
    .replace(/\\\(([\s\S]*?)\\\)/g, (_, m) => tex(m))
    .replace(/\$([^\s$][^$\n]*?[^\s$]|[^\s$])\$/g, (_, m) => tex(m)) // "$50 and $30" is money, not maths: it has a space before the second $
    // A formula that has not finished (the answer is still streaming, or was cut off): show what there is, without the raw delimiter.
    .replace(/\\\[([\s\S]*)$/, (_, m) => block(m))
    .replace(/\\\(([\s\S]*)$/, (_, m) => tex(m));
}

export function cleanMath(text) {
  const s = String(text || '');
  if (!/[\\$]/.test(s)) return s;
  return s.split(/(```[\s\S]*?(?:```|$))/g).map((part, i) => (i % 2 ? part : convert(part))).join(''); // code blocks are left alone
}
