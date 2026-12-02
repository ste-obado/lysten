import { describe, it, expect } from 'vitest';
import { addSelection, kindOf, resolve, selectionPayload, selTag, SEL_CAP } from './context.js';

const DB = 'id | name | created_at\n1 | Alice | 2024-01-01\n2 | Bob | NULL\n3 | Cara | 2024-03-09';
const GROQ = 'Groq is an inference API that runs open models very fast.';
const ERR = 'Traceback (most recent call last):\n  File "app.py", line 3\nKeyError: user_id';
const CODE = 'def total(items):\n    return sum(i.price for i in items)';

// A tiny stand-in for the card: it keeps the three contexts and feeds resolve() the way useCard does.
function chat() {
  const c = { selections: [], active: null, focus: null, messages: [] };
  return {
    c,
    highlight(text, source = 'selection') {
      const r = addSelection(c.selections, { text, source });
      c.selections = r.list; c.active = r.sel.id; c.focus = r.sel.id; return r.sel;
    },
    ask(q, answer = 'ok') {
      const res = resolve(q, { selections: c.selections, activeId: c.active, focusId: c.focus, messages: c.messages });
      if (res.intent === 'local') { c.messages.push({ role: 'user', content: q, local: true }, { role: 'assistant', content: res.answer, local: true }); if (res.targets[0]) c.focus = res.targets[0].id; return res; }
      const sel = res.targets.map((t) => t.id);
      c.messages.push({ role: 'user', content: q, sel }, { role: 'assistant', content: answer, sel });
      if (res.targets.length) c.focus = res.targets[res.targets.length - 1].id;
      return res;
    },
  };
}

describe('kinds', () => {
  it('tells errors, tables, code and plain text apart', () => {
    expect(kindOf(ERR)).toBe('error');
    expect(kindOf(DB)).toBe('data');
    expect(kindOf(CODE)).toBe('code');
    expect(kindOf('Groq is a company that makes fast chips.')).toBe('text');
  });
});

describe('the selection list', () => {
  it('keeps every selection and makes the newest active', () => {
    const t = chat(); const a = t.highlight(DB); const b = t.highlight(GROQ);
    expect(t.c.selections.map((s) => s.id)).toEqual([a.id, b.id]);
    expect(t.c.active).toBe(b.id);
  });
  it('highlighting the same text again adds nothing', () => {
    const t = chat(); t.highlight(DB); t.highlight(GROQ); const again = t.highlight(DB);
    expect(t.c.selections).toHaveLength(2); expect(t.c.active).toBe(again.id);
  });
  it('ignores empty text and drops only the oldest beyond the cap', () => {
    const t = chat();
    expect(addSelection([], { text: '   ' }).sel).toBeNull();
    for (let i = 0; i < SEL_CAP + 3; i++) t.highlight(`note number ${i} about topic${i}`);
    expect(t.c.selections).toHaveLength(SEL_CAP);
    expect(t.c.selections[0].text).toContain('number 3');
  });
});

describe('your 7-step example', () => {
  it('follows the whole conversation', () => {
    const t = chat();
    // 1. highlight a database output and ask to explain it
    const db = t.highlight(DB);
    let r = t.ask('Explain this', 'This database output lists three users and a missing date for Bob.');
    expect(r.intent).toBe('ask'); expect(r.targets.map((s) => s.id)).toEqual([db.id]); expect(r.history).toEqual([]);

    // 2. an unrelated Docker question: no selection is sent, only the last exchange
    r = t.ask('What is a Docker volume?', 'A volume keeps container data on the host.');
    expect(r.targets).toEqual([]); expect(r.history).toHaveLength(2); expect(r.followUp).toBe(false);

    // 3. back to the database discussion: its selection AND what was said about it, not the Docker answer
    r = t.ask('Go back to the database discussion', 'Sure. Bob has no date.');
    expect(r.targets.map((s) => s.id)).toEqual([db.id]); expect(r.returning).toBe(true);
    expect(r.history.map((m) => m.content).join(' ')).toContain('three users');
    expect(r.history.map((m) => m.content).join(' ')).not.toContain('Docker');

    // 4. highlight Groq and ask about it
    const groq = t.highlight(GROQ);
    r = t.ask('Explain this', 'Groq runs models on special chips.');
    expect(r.targets.map((s) => s.id)).toEqual([groq.id]);

    // 5. what did I highlight previously? answered locally with the database output
    r = t.ask('What did I highlight before this?');
    expect(r.intent).toBe('local'); expect(r.answer).toContain('Bob'); expect(r.answer).not.toContain('Groq is an inference');

    // 6. compare the database output and Groq
    r = t.ask('Compare the database output and Groq');
    expect(r.targets.map((s) => s.id).sort()).toEqual([db.id, groq.id].sort());
    r = t.ask('Compare both');
    expect(r.targets).toHaveLength(2);

    // 7. keep going without selecting again
    r = t.ask('why is that?');
    expect(r.followUp).toBe(true); expect(r.history.length).toBeGreaterThan(0);
  });
});

describe('natural-language references', () => {
  const three = () => { const t = chat(); const e = t.highlight(ERR); const c = t.highlight(CODE); const g = t.highlight(GROQ); return { t, e, c, g }; };
  it('"explain this" is the current selection', () => { const { t, g } = three(); expect(t.ask('Explain this').targets[0].id).toBe(g.id); });
  it('"what did I highlight?" returns the current one, locally', () => {
    const { t } = three(); const r = t.ask('What did I highlight?');
    expect(r.intent).toBe('local'); expect(r.answer).toContain('Groq is an inference');
  });
  it('"go back to the first one" returns the first', () => { const { t, e } = three(); expect(t.ask('Go back to the first one').targets[0].id).toBe(e.id); });
  it('"explain the previous error" finds the earlier error', () => { const { t, e } = three(); expect(t.ask('Explain the previous error').targets[0].id).toBe(e.id); });
  it('"selection 2" and "the second one" work', () => {
    const { t, c } = three();
    expect(t.ask('explain selection 2').targets[0].id).toBe(c.id);
    expect(t.ask('and the second one?').targets[0].id).toBe(c.id);
  });
  it('lists everything', () => {
    const { t } = three(); const r = t.ask('Show all my highlights');
    expect(r.intent).toBe('local'); expect(r.answer).toContain('3 things'); expect(r.answer).toContain('(latest)');
  });
  it('says so when there is nothing before', () => {
    const t = chat(); t.highlight(DB); expect(t.ask('what did I highlight before this?').answer).toContain('nothing highlighted before');
  });
  it('says so when nothing was highlighted', () => {
    expect(chat().ask('what did I highlight?').answer).toContain('not highlighted anything');
  });
  it('a question that merely mentions highlighting but wants an explanation is sent to the model', () => {
    const { t, e } = three(); const r = t.ask('Explain what I highlighted first');
    expect(r.intent).toBe('ask'); expect(r.targets[0].id).toBe(e.id);
  });
});

describe('context is not sent when it is not needed', () => {
  it('a new topic carries no selection and only the last exchange', () => {
    const t = chat(); t.highlight(DB); t.ask('Explain this');
    const r = t.ask('How do I install Kubernetes on Ubuntu?');
    expect(r.targets).toEqual([]); expect(r.history).toHaveLength(2); expect(r.history[0].content).toContain('Explain this'); expect(r.history[0].content).toContain('Context:'); // the earlier question goes back with its highlight
  });
  it('a short follow-up keeps the last exchange', () => {
    const t = chat(); t.ask('What is Redis?', 'An in-memory store.');
    const r = t.ask('and how do I start it?'); expect(r.history).toHaveLength(2);
  });
  it('a question about the highlighted content without a pronoun still finds it', () => {
    const t = chat(); t.highlight(DB); const r = t.ask('why is created_at NULL for Bob');
    expect(r.targets).toHaveLength(1);
  });
  it('never sends more than four earlier messages', () => {
    const t = chat(); t.highlight(DB);
    for (let i = 0; i < 6; i++) t.ask(`explain this part ${i}`);
    expect(t.ask('and this?').history.length).toBeLessThanOrEqual(4);
  });
});

describe('what is sent', () => {
  it('one selection goes as it is, several go labelled and fit the limit', () => {
    const t = chat(); const a = t.highlight('x'.repeat(5000)); const b = t.highlight('y'.repeat(5000));
    expect(selectionPayload([a], t.c.selections)).toHaveLength(5000);
    const both = selectionPayload([a, b], t.c.selections);
    expect(both.length).toBeLessThanOrEqual(6000); expect(both).toContain('[Selection 1 of 2'); expect(both).toContain('[Selection 2 of 2');
  });
  it('tags a question with the selections it used', () => {
    const t = chat(); const a = t.highlight(DB); t.highlight(GROQ);
    expect(selTag(t.c.selections, [a.id])).toMatch(/^#1 id \| name/);
  });
});

describe('isolation', () => {
  it('a different chat starts with its own empty list', () => {
    const one = chat(); one.highlight(DB); const two = chat();
    expect(two.c.selections).toHaveLength(0); expect(two.ask('what did I highlight?').answer).toContain('not highlighted anything');
  });
});

describe('regression: terse follow-ups after a highlight', () => {
  const FIVE = 'Answer these five questions. Question 1 What is the difference between these two \u2014';
  it('fragments keep the last exchanges and do not re-attach an unrelated highlight', () => {
    const t = chat(); t.highlight(FIVE);
    t.ask('hello', 'Hello'); t.ask('just give the answer', '1. ...');
    t.ask('give me a code of hello world in visual basic language', 'Module HelloWorld ...');
    for (const q of ['what of python', 'what of in c#', 'programme in c#', 'i meant just in a simple c++ hello world lang']) {
      const r = t.ask(q, 'code');
      expect(r.targets, q).toEqual([]);            // the five-questions highlight is not sent
      expect(r.history.length, q).toBeGreaterThan(0); // but the last exchange is
    }
  });
  it('earlier discussion only re-links a highlight when the user goes back to it', () => {
    const t = chat(); t.highlight(DB); t.ask('explain this', 'It lists three users in a database table.');
    expect(t.ask('give me a hello world in python').targets).toEqual([]);
    expect(t.ask('go back to the database discussion').targets).toHaveLength(1);
  });
});

describe('regression: a plain typed chat with no highlight', () => {
  it('every message keeps the last exchanges, even a longer one with no pronoun', () => {
    const t = chat(); t.ask('give me hello world in c#', 'code');
    for (const q of ['what of python', 'programme in c# with a loop and user input', 'how do I install kubernetes on ubuntu']) {
      const r = t.ask(q, 'ok'); expect(r.targets).toEqual([]); expect(r.history.length, q).toBeGreaterThan(0);
    }
  });
});
