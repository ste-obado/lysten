// Selection memory. Pure functions: no React, no Electron, no network.
//
// Three things are kept apart, per conversation:
//   conversation history  the questions and answers (chat.messages)
//   selection history     everything the user highlighted (chat.selections), never overwritten
//   active selection      the newest highlight (chat.activeSel); `focusSel` is the one being talked about right now
//
// resolve() reads a typed message and decides, on this computer and without calling the model:
//   - is it a question about the highlights themselves ("what did I highlight before this?")  -> answered locally
//   - which selection(s) does it mean ("this", "the first one", "compare both", "the previous error", "the database output")
//   - which earlier messages are worth sending (a follow-up, a return to an earlier topic, or none for a new topic)

export const SEL_CAP = 12;        // selections kept per conversation; the oldest is dropped beyond this
const SEL_KEEP = 6000;            // characters kept per selection: the same most the server takes for one request
export const SEND_MAX = 6000;     // the most text the server accepts for one request
const HISTORY_CTX = 1500;         // characters of an earlier question's highlight that go back with it
const HISTORY_MAX = 4;            // messages sent along: the last two exchanges

const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
const oneLine = (s) => String(s || '').replace(/\s+/g, ' ').trim();

// ---------- what kind of thing was highlighted ----------
const ERROR_RE = /\b(error|exception|traceback|stack ?trace|fatal|failed|failure|errno|segmentation fault|panic|refused|denied|syntaxerror|typeerror|nameerror|valueerror|keyerror|referenceerror)\b|\bat \S+:\d+/i;
const DATA_RE = /\|.*\|/;
const CODE_RE = /(^\s*(def|class|import|from|const|let|var|function|return|select|insert|update|delete|create|alter|docker|npm|pip|git|sudo|cd|fn|pub|package|public|private)\b)|[{};]\s*$|=>|<\/?[a-z][^>]*>/im;

export function kindOf(text) {
  const t = String(text || '');
  if (ERROR_RE.test(t) && t.length < 3000) return 'error';
  const lines = t.split('\n').filter((l) => l.trim());
  const tabular = lines.length >= 3 && lines.filter((l) => /\t| {3,}/.test(l)).length >= Math.ceil(lines.length * 0.6);
  if (DATA_RE.test(t) || tabular) return 'data';
  if (CODE_RE.test(t)) return 'code';
  return 'text';
}
export const KIND_NAME = { error: 'error', data: 'table / output', code: 'code', text: 'text' };

export function labelOf(text, kind) {
  const lines = String(text).split('\n').map(oneLine).filter(Boolean);
  const pick = (kind === 'error' && lines.find((l) => ERROR_RE.test(l))) || lines.find((l) => /[\p{L}\p{N}]/u.test(l)) || lines[0] || '';
  return pick.length > 44 ? `${pick.slice(0, 43)}…` : pick;
}

// ---------- words that identify a selection or a question ----------
const STOP = new Set(`correct incorrect answer answers anser ansr answr anwser option options choice choices question questions quiz true false right wrong best following statement select choose sure really exact exactly saying says mean means read tell give show follow orders please check verify confirm
  the a an and or but if then than so to of in on at by for with from into onto over under about after before
  is are was were be been being am do does did done has have had having can could should would will shall may might must not no nor
  i me my mine we our us you your yours he him his she her it its they them their this that these those here there what which who whom whose
  when where why how all any both each few more most other some such only own same too very just also again once as up down out off
  please explain show tell give make want need help let know think look see say said ask asked go back return come get got use used using
  example examples simple simply terms mean means meant work works working thing things stuff one ones way really still even well
  highlight highlighted highlighting select selected selection selections text code error errors output outputs result results data
  table tables name names time times value values type types number numbers file files list line lines first second third last latest
  previous earlier before current newest oldest next discussion discussed talked talking conversation question questions answer answers
  summary summarize summarise key points point main ideas idea short shorter long longer brief briefly quick quickly detail details detailed
  bullet bullets step steps easy easier simpler plain words word sentence sentences paragraph thanks thank yes okay little lot many much less
  translate translation rewrite rephrase paraphrase shorten grammar formal informal casual tone professional friendly polite proofread improve
  fix debug review convert format reformat bug bugs problem problems issue issues mistake mistakes typo typos wrong right
  english french spanish german swahili kiswahili arabic hindi chinese japanese portuguese italian russian korean`
  .split(/\s+/).filter(Boolean));

const tokens = (s) => (String(s || '').toLowerCase().match(/c\+\+|c#|f#|\.net|[\p{L}\p{N}_]{3,}/gu) || []).filter((w) => !STOP.has(w) && !/^\d+$/.test(w));

function keywordsOf(sel, messages, useDiscussion = false) {
  const bag = new Map();
  const add = (s, weight) => tokens(s).forEach((w) => bag.set(w, Math.max(bag.get(w) || 0, weight)));
  add(sel.text, 1); add(sel.label, 1.5);
  // The discussion about it counts only when the user is going back to it ("go back to the database discussion").
  // Otherwise a chat that drifted to "hello world" would keep matching the old highlight on every later message.
  if (useDiscussion) messages.forEach((m) => { if (!m.local && Array.isArray(m.sel) && m.sel.includes(sel.id)) add(String(m.content || '').slice(0, 500), 1); });
  return bag;
}

// ---------- the list ----------
export function addSelection(list, { text, source = 'selection' }, now = Date.now()) {
  const t = String(text || '').trim();
  const imageOnly = !t && source === 'screen'; // a screenshot the OCR could not read is still something the user captured
  if (!t && !imageOnly) return { list, sel: null, added: false };
  const same = t ? list.find((s) => norm(s.text) === norm(t)) : null;
  if (same) return { list, sel: same, added: false }; // highlighting the same thing again just makes it active again
  const kind = kindOf(t);
  const sel = { id: `s${now.toString(36)}${Math.random().toString(36).slice(2, 5)}`, text: t.slice(0, SEL_KEEP), kind, label: imageOnly ? 'Screenshot' : labelOf(t, kind), source, at: now };
  return { list: [...list, sel].slice(-SEL_CAP), sel, added: true };
}

export const ordinalName = (i, n) => (i === n - 1 ? 'latest' : i === n - 2 ? 'previous' : `#${i + 1}`);
// "#2 Groq" style tag for the bubble under a question
export function selTag(list, ids = []) {
  return ids.map((id) => list.findIndex((s) => s.id === id)).filter((i) => i >= 0)
    .map((i) => `#${i + 1} ${list[i].label.length > 26 ? `${list[i].label.slice(0, 25)}…` : list[i].label}`).join(' + ');
}

// ---------- reading the question ----------
const ORD_WORDS = [[/\b(first|1st|earliest|original|oldest)\b/, 0], [/\b(second|2nd)\b/, 1], [/\b(third|3rd)\b/, 2], [/\b(fourth|4th)\b/, 3], [/\b(fifth|5th)\b/, 4]];
const NEWEST = /\b(last one|latest|newest|most recent|the last|current|latest one)\b/;
const BEFORE = /\b(previous|previously|prior|earlier|before (this|that|it|the)|the one before|one before|last time|older)\b/;
const COMPARE = /\b(compare|comparison|compared|difference|differences|differ|differs|different|differently|versus|vs|both|similar|similarities|similarity|contrast|together|relate|relation|connect)\b|\bbetween\b/;
const ALL_WORDS = /\b(all|every|everything|each|list|selections|highlights)\b/;
const ACTION = /\b(explain|summari[sz]e|compare|translate|fix|rewrite|debug|why|how|simplify|define|check|analy[sz]e|difference|improve|shorten|solve|optimi[sz]e|convert|describe)\b/;
const HIGHLIGHT_Q = /\b(what|which)\b[^?]*\b(highlight|select|captur|cop)\w*|\b(show|list|tell me|remind me|bring up|read back|give me back|repeat)\b[^?]*\b(highlight\w*|selections?|selected)\b|\bwhat('?s| is| was) (highlighted|selected)\b/;
const PRONOUN = /\b(this|that|these|those|it|its|the selection|selected|highlighted|above|here)\b|\bthe (text|code|error|output|snippet|query|table|result|screenshot)\b/;
const FOLLOW_START = /^(i meant|i mean|what of|what if|instead|actually|no|not that|try|use|in [a-z+#.]+|and|but|so|also|then|why|how come|what about|how about|what does (that|it|this)|can you|could you|please|more|continue|go on|elaborate|again|ok|okay|thanks?|now|next|same|shorter|longer|simpler|in (a )?(table|list|bullets?)|make (it|that|this)|give me (an )?(example|more)|show me)\b/;
const FOLLOW_PRON = /\b(it|its|that|this|those|these|them|they|there|above|same|again|former|latter)\b/;
const GO_BACK = /\b(go back|back to|earlier|discussion|discussed|talked|we said|you said|you told|before)\b/;
const SHOT_Q = /\b(screenshot|screen|image|picture|photo|chart|graph|diagram|table|figure|slide|page)\b|\b(question|exercise|problem|part|step|item|number|no\.?|q)\s*#?\d+\b/;
const CONTINUE = /\b(sure|really|exact|exactly|verify|confirm|double[- ]?check|mistake|wrong|incorrect|correct|answers?|anser|options?|choices?|questions?|quiz|read|reads?|says?|saying|means?|repeat|again)\b/;
const KIND_WORDS = [[/\b(errors?|exceptions?|tracebacks?|stack ?traces?)\b/, 'error'], [/\b(code|snippet|function|query|command|script)\b/, 'code']];

function indexSet(q, n, activeIdx) {
  const out = [];
  ORD_WORDS.forEach(([re, i]) => { if (re.test(q) && i < n) out.push(i); });
  const num = q.match(/\b(?:selection|highlight(?:ed)?|snippet|number|#)\s*(\d+)\b/);
  if (num && +num[1] >= 1 && +num[1] <= n) out.push(+num[1] - 1);
  if (NEWEST.test(q)) out.push(n - 1);
  if (BEFORE.test(q) && activeIdx > 0) out.push(activeIdx - 1);
  return [...new Set(out)];
}

function previousOfKind(list, kind, activeIdx, wantEarlier) {
  const idx = list.map((s, i) => [s, i]).filter(([s]) => s.kind === kind).map(([, i]) => i);
  if (!idx.length) return null;
  const before = idx.filter((i) => i < activeIdx);
  if (wantEarlier) return before.length ? before[before.length - 1] : (idx.length && idx[idx.length - 1] !== activeIdx ? idx[idx.length - 1] : null);
  return idx.includes(activeIdx) ? activeIdx : idx[idx.length - 1];
}

function topicMatches(q, list, messages, quoted = new Set()) {
  const useDiscussion = GO_BACK.test(q);
  const qt = new Set(tokens(q).filter((w) => !quoted.has(w))); // words copied back from the AI's own answers do not name a topic
  if (!qt.size) return [];
  return list.map((s, i) => {
    const bag = keywordsOf(s, messages, useDiscussion);
    let score = 0;
    qt.forEach((w) => { if (bag.has(w)) score += bag.get(w); });
    return { i, score };
  }).filter((x) => x.score >= 1).sort((a, b) => b.score - a.score || b.i - a.i);
}

const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s);
const fence = (s) => `\`\`\`\n${clip(s, 1800)}\n\`\`\``;

function localAnswer(q, list, activeIdx, idxs) {
  const n = list.length;
  if (!n) return 'You have not highlighted anything in this chat yet. Highlight some text and press the shortcut.';
  if (ALL_WORDS.test(q) && idxs.length === 0) {
    const rows = list.map((s, i) => `${i + 1}. **${KIND_NAME[s.kind]}**: ${s.label || '(no text)'}${i === n - 1 ? ' (latest)' : i === activeIdx && i !== n - 1 ? ' (active)' : ''}`);
    return `You highlighted ${n} ${n === 1 ? 'thing' : 'things'} in this chat:\n\n${rows.join('\n')}`;
  }
  let picks = idxs;
  if (!picks.length) picks = [activeIdx];
  if (BEFORE.test(q) && !idxs.length) picks = [activeIdx - 1];
  const out = [];
  for (const i of picks) {
    if (i < 0 || i >= n) { out.push('There is nothing highlighted before this one.'); continue; }
    if (!list[i].text) { out.push(`Selection ${i + 1} of ${n} is a screenshot with no readable text.`); continue; }
    out.push(`${picks.length > 1 || n > 1 ? `Selection ${i + 1} of ${n} (${ordinalName(i, n)}, ${KIND_NAME[list[i].kind]}):\n\n` : 'You highlighted:\n\n'}${fence(list[i].text)}`);
  }
  return out.join('\n\n');
}

// ---------- the main entry point ----------
// state: { selections, activeId, focusId, messages }   messages: [{role, content, sel?, local?}]
// returns { intent: 'local', answer, targets }  or  { intent: 'ask', targets, history, followUp, returning, reason }
export function resolve(question, { selections = [], activeId = null, focusId = null, messages = [] } = {}) {
  const q = oneLine(question).toLowerCase().replace(/[?!.]+$/, '');
  const n = selections.length;
  const activeIdx = Math.max(0, selections.findIndex((s) => s.id === activeId) >= 0 ? selections.findIndex((s) => s.id === activeId) : n - 1);
  const focusIdx = selections.findIndex((s) => s.id === focusId);
  const real = messages.filter((m) => (m.role === 'user' || m.role === 'assistant') && !m.local);
  // Pasting the AI's wrong answer back ("it gave me this answer [E315 aed") must not look like naming another highlight whose text has the same words.
  const quoted = new Set(real.filter((m) => m.role === 'assistant').slice(-2).flatMap((m) => tokens(m.content)));

  const idxs = n ? indexSet(q, n, activeIdx) : [];
  const words = q.split(' ').filter(Boolean).length;

  // 1. "What did I highlight?" and friends: answered here, no model call, no limit used.
  if (HIGHLIGHT_Q.test(q) && !ACTION.test(q) && !COMPARE.test(q)) {
    const targets = idxs.length ? idxs.map((i) => selections[i]) : (ALL_WORDS.test(q) ? [] : [selections[BEFORE.test(q) ? activeIdx - 1 : activeIdx]].filter(Boolean));
    return { intent: 'local', answer: localAnswer(q, selections, activeIdx, idxs), targets, history: [], followUp: false, returning: false, reason: 'highlight-question' };
  }

  let picked = []; let reason = 'none';

  // 2. Comparing: two or more selections.
  if (n && COMPARE.test(q)) {
    const topical = topicMatches(q, selections, messages, quoted);
    if (idxs.length >= 2) { picked = idxs; reason = 'compare-ordinals'; }
    else if (topical.length >= 2 && topical[0].score >= 1 && topical[1].score >= 1) { picked = [topical[0].i, topical[1].i]; reason = 'compare-topics'; }
    else if (n >= 2) { picked = [activeIdx === 0 ? 1 : activeIdx - 1, activeIdx]; reason = 'compare-last-two'; }
    else { picked = [activeIdx]; reason = 'compare-only-one'; }
  }

  // 3. A single named one: "the first one", "the previous error", "selection 2".
  if (!picked.length && n) {
    const kindHit = KIND_WORDS.find(([re]) => re.test(q));
    if (kindHit && (BEFORE.test(q) || /\bthe (error|code)\b/.test(q) || NEWEST.test(q))) {
      const i = previousOfKind(selections, kindHit[1], activeIdx, BEFORE.test(q));
      if (i !== null) { picked = [i]; reason = `kind-${kindHit[1]}`; }
    }
    if (!picked.length && idxs.length) { picked = [idxs[idxs.length - 1]]; reason = 'ordinal'; }
  }

  // 3b. "question 6", "exercise 2": the highlight that starts with that number (a quiz page captured one question at a time).
  if (!picked.length && n) {
    const num = q.match(/\b(?:question|exercise|problem|q)\s*#?(\d{1,3})\b/i);
    if (num) {
      const starts = new RegExp(`^\\s*(?:question|exercise|problem|q)\\s*#?${num[1]}\\b`, 'i');
      for (let i = n - 1; i >= 0; i--) if (starts.test(selections[i].text.slice(0, 60))) { picked = [i]; reason = 'question-no'; break; }
    }
  }

  // 4. A topic word: "go back to the database discussion", "what about Groq".
  if (!picked.length && n) {
    const topical = topicMatches(q, selections, messages, quoted);
    if (topical.length) {
      // A word that two highlights share must not pull you off the one you are working on: near-ties go to the focus.
      const f = focusIdx >= 0 ? topical.find((x) => x.i === focusIdx) : null;
      picked = [f && f.score >= topical[0].score - 0.5 ? focusIdx : topical[0].i]; reason = 'topic';
    }
  }

  // 4b. "question 3", "the chart": the newest highlight is a screenshot and the message points at what is in it.
  if (!picked.length && n && selections[activeIdx].source === 'screen' && SHOT_Q.test(q)) { picked = [activeIdx]; reason = 'screen-ref'; }

  // 5. "this", "it", "the selection": the one being talked about (the newest highlight resets that to itself).
  if (!picked.length && n && PRONOUN.test(q)) {
    picked = [focusIdx >= 0 ? focusIdx : activeIdx]; reason = focusIdx >= 0 ? 'pronoun-focus' : 'pronoun-active';
  }

  // 5b. Doubting, checking or re-reading what was just discussed ("are you sure", "give the exact question", "what are the options"):
  //     the highlight the last question used stays attached.
  const lastUsed = [...real].reverse().find((m) => m.role === 'user' && !m.carry);
  if (!picked.length && n && focusIdx >= 0 && lastUsed && Array.isArray(lastUsed.sel) && lastUsed.sel.length && CONTINUE.test(q)) { picked = [focusIdx]; reason = 'continue'; }

  // 6. A message with no topic of its own ("explain simply", "give me an example", "translate to French") is about what is
  //    highlighted. So is the first message of a chat: the user highlighted something and then typed.
  if (!picked.length && n && (!tokens(q).filter((w) => !quoted.has(w)).length || !real.length)) {
    picked = [focusIdx >= 0 ? focusIdx : activeIdx]; reason = !real.length ? 'first-message' : 'no-topic';
  }

  const targets = picked.map((i) => selections[i]).filter(Boolean);
  // A short message inside a running chat is a follow-up even with no "it" or "that" in it ("what of python", "programme in c#").
  const followUp = targets.length > 0 || (words <= 14 && (FOLLOW_START.test(q) || FOLLOW_PRON.test(q))) || (real.length > 0 && words <= 4);

  // Which earlier messages go along. A new, unrelated question sends none.
  let history = [];
  let returning = false;
  if (targets.length) {
    const ids = new Set(targets.map((t) => t.id));
    const lastUser = [...real].reverse().find((m) => m.role === 'user');
    const sameTopic = !!(lastUser && Array.isArray(lastUser.sel) && lastUser.sel.some((id) => ids.has(id)));
    // Nothing of this chat's own yet (a new chat, or a linked chat that only has the carried exchanges): send what there is.
    if (sameTopic || !real.some((m) => !m.carry)) history = real.slice(-HISTORY_MAX);
    else {
      returning = true; // back to something discussed earlier: send what was said about it, not whatever came last
      const pairs = [];
      for (let i = 0; i < real.length - 1; i++) {
        if (real[i].role === 'user' && real[i + 1].role === 'assistant' && Array.isArray(real[i].sel) && real[i].sel.some((id) => ids.has(id))) pairs.push(real[i], real[i + 1]);
      }
      // A highlight nobody has discussed yet has no earlier exchanges of its own. If the message reads as a follow-up
      // ("and this one?"), keep the last exchange so the model knows what "this one" is being compared with.
      const fragment = (words <= 14 && (FOLLOW_START.test(q) || FOLLOW_PRON.test(q))) || words <= 4;
      history = pairs.length ? pairs.slice(-HISTORY_MAX) : (fragment ? real.slice(-2) : []);
    }
  } else if (followUp || (n === 0 && real.length > 0)) {
    // A follow-up, or a chat with no highlight (a plain conversation): keep the last two exchanges.
    history = real.slice(-HISTORY_MAX);
  } else {
    // Looks like a new topic. Keep the last exchange anyway: dropping everything is what made replies feel unrelated
    // ("programme in c# with a loop" lost the hello-world talk). One exchange is cheap and the model ignores what does not fit.
    history = real.slice(-2);
  }

  const now = new Set(targets.map((t) => t.id));
  const withContext = ({ role, content, sel }) => {
    if (role !== 'user' || !Array.isArray(sel) || !sel.length || sel.every((id) => now.has(id))) return { role, content }; // this message carries it already
    const text = sel.map((id) => selections.find((x) => x.id === id)?.text || '').filter(Boolean).join('\n\n').slice(0, HISTORY_CTX);
    return { role, content: text ? `Context:\n---\n${text}\n---\n\nQuestion: ${content}` : content };
  };
  return { intent: 'ask', targets, history: history.map(withContext), followUp, returning, reason };
}

// The text sent as context. One selection goes as it is; several go labelled so the model can tell them apart.
export function selectionPayload(targets, list = [], max = SEND_MAX) {
  if (!targets.length) return '';
  if (targets.length === 1) return targets[0].text.slice(0, max);
  const each = Math.floor((max - 90 * targets.length) / targets.length);
  const n = list.length;
  return targets.map((t, k) => {
    const i = list.findIndex((s) => s.id === t.id);
    const when = i >= 0 ? ordinalName(i, n) : `${k + 1}`;
    return `[Selection ${k + 1} of ${targets.length} (${when}): ${t.label}]\n${t.text.slice(0, each)}`;
  }).join('\n\n').slice(0, max);
}
