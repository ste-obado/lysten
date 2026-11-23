const L = window.lysten;
const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') n.className = v; else if (k.startsWith('on')) n.addEventListener(k.slice(2), v); else n.setAttribute(k, v);
  }
  kids.flat().forEach((c) => n.append(c));
  return n;
};
const clear = (n) => { while (n.firstChild) n.removeChild(n.firstChild); };
// Two windows share this page: a small popup next to the pointer, and a bigger panel (history, plans, settings).
const MODE = new URLSearchParams(location.search).get('mode') === 'panel' ? 'panel' : 'popup';
document.documentElement.dataset.mode = MODE;
const HOME = MODE === 'panel' ? 'history' : 'ask';

const PRIMARY = [['explain', 'Explain'], ['summarize', 'Summarize'], ['simplify', 'Simplify'], ['define', 'Define'], ['translate', 'Translate']];
const WRITE = [['rewrite', 'Rewrite'], ['fix_grammar', 'Fix grammar'], ['formal', 'Make formal'], ['shorten', 'Shorten']];
const WORK = [['check_fine_print', 'Check fine print'], ['reply_options', 'Reply options'], ['extract_data', 'Extract data'], ['debug_code', 'Debug code']];
const SCREEN = [['copy_table', 'Copy as table'], ['explain_chart', 'Explain chart'], ['mpesa_extract', 'M-Pesa receipt']];
const SCREEN_MORE = [['copy_csv', 'Copy as CSV']];
let moreOpen = false;
const REPLACE = new Set(['rewrite', 'fix_grammar', 'formal', 'shorten']);
const LANGS = ['English', 'Kiswahili', 'French', 'Spanish', 'German', 'Arabic', 'Hindi', 'Chinese'];
const REMAIN_LABEL = { text_day: 'text today', shots_day: 'screenshots today', visual_day: 'visual today', visual_week: 'visual this week' };

let ctx = { text: '', source: 'typed', confidence: 0, preview: null };
let customs = [];
let seq = 0, current = null, convo = [], lang = 'English', busy = false;

// ---------- views ----------
function show(tab) {
  document.querySelectorAll('#tabs button').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === tab)));
  ['ask', 'history', 'mine', 'plan', 'dev'].forEach((t) => { $(t).hidden = t !== tab; });
  $('foot').hidden = tab !== 'ask';
  if (tab === 'history') renderHistory();
  if (tab === 'mine') renderCustoms();
  if (tab === 'plan') renderPlan();
  if (tab === 'dev') renderDev();
}
function goto(tab) { if (MODE === 'popup' && tab !== 'ask') L.openPanel(tab); else show(tab); }
document.querySelectorAll('#tabs button').forEach((b) => b.addEventListener('click', () => show(b.dataset.tab)));
$('menuBtn').addEventListener('click', () => L.openPanel('history'));
L.on('panel:tab', (t) => show(t));
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') L.hide(); });

function banner(text, kind, action) {
  const b = $('banner'); clear(b); b.className = 'banner' + (kind === 'error' ? ' error' : '');
  b.append(text);
  if (action) b.append(el('button', { onclick: action.fn }, action.label));
  b.hidden = !text;
}

// ---------- context ----------
function renderContext() {
  const c = $('context'); clear(c);
  const isScreen = ctx.source === 'screen';
  if (ctx.preview) c.append(el('img', { src: ctx.preview, alt: 'Screenshot' }));
  if (isScreen) c.append(el('div', { class: 'label' }, ctx.confidence ? `Read from screen, ${ctx.confidence}% sure` : 'Reading the screen...'));
  else c.append(el('div', { class: 'label' }, ctx.text ? (ctx.manual ? 'Copied text' : 'Selected text') : 'Nothing selected'));
  if (ctx.text) c.append(el('div', { class: 'text' }, el('span', {}, ctx.text)));
  else if (!isScreen) c.append(el('div', { class: 'hint' }, 'Highlight text and press the shortcut, or just type a question below.'));

  const tip = $('tip');
  tip.hidden = !(ctx.copyFailed);
  tip.textContent = ctx.manual ? 'On this system Lysten cannot copy for you. Copy your text first (Ctrl+C), then press the shortcut. You can also press Ctrl+Shift+S and drag over the text.' : "Couldn't copy anything. If the page blocks selecting, try your browser's Reader Mode (Edge or Firefox: F9; Chrome: More tools, then Reading mode), or press Ctrl+Shift+S and drag over the text.";
  if (isScreen && ctx.confidence && (ctx.confidence < 70 || ctx.text.length < 15)) {
    tip.hidden = false;
    tip.textContent = 'The text is hard to read. Use a visual action below, or capture a larger, clearer area.';
  }
  renderChips();
}

function renderChips() {
  const box = $('chips'); clear(box);
  const hasText = !!ctx.text.trim(), isScreen = ctx.source === 'screen';
  if (!hasText && !isScreen) return;
  const mk = (id, label, extra = {}) => el('button', { class: 'chip', onclick: () => run(id, extra) }, label);
  const row = (items) => el('div', { class: 'group' }, el('div', { class: 'items' }, items));

  if (hasText) box.append(row(PRIMARY.map(([id, label]) => mk(id, label))));
  if (hasText && ctx.source === 'selection') box.append(row(WRITE.map(([id, label]) => mk(id, label))));
  if (isScreen) {
    const items = [];
    if (hasText) items.push(el('button', { class: 'chip', onclick: showLocalText }, 'Extract text (free)'));
    SCREEN.forEach(([id, label]) => items.push(mk(id, label, { visual: true })));
    box.append(row(items));
  }

  // Everything else lives behind "More" so the popup stays small.
  const more = el('div', { class: 'moreBox', hidden: '' });
  more.hidden = !moreOpen;
  if (hasText) {
    more.append(row(WORK.map(([id, label]) => mk(id, label))));
    if (customs.length) more.append(row(customs.map((c) => el('button', { class: 'chip', onclick: () => run('custom', { instruction: c.prompt, name: c.name }) }, c.name))));
    const sel = el('select', { 'aria-label': 'Translate to' }, LANGS.map((n) => el('option', { value: n }, n)));
    sel.value = lang;
    sel.addEventListener('change', (e) => { lang = e.target.value; L.settings.set({ lang }); });
    more.append(el('div', { class: 'lang' }, 'Translate to ', sel));
  }
  if (isScreen) more.append(row(SCREEN_MORE.map(([id, label]) => mk(id, label, { visual: true }))));
  const toggle = el('button', { class: 'chip more', 'aria-expanded': String(moreOpen) }, moreOpen ? 'Less' : 'More');
  toggle.addEventListener('click', () => { moreOpen = !moreOpen; renderChips(); });
  const lastRow = box.lastElementChild; // keep the toggle on the last row of chips to save height
  (lastRow ? lastRow.querySelector('.items') : box).append(toggle);
  box.append(more);
}

function showLocalText() { // OCR text shown straight away: no server call, no limit used
  current = { id: ++seq, action: 'extract_text', text: ctx.text, done: true };
  $('answerWrap').hidden = false; $('answer').textContent = ctx.text; $('replace').hidden = true; banner('');
}

// ---------- running actions ----------
function setBusy(v) { busy = v; $('send').disabled = v; document.querySelectorAll('.chip').forEach((b) => { b.disabled = v; }); }

async function run(action, opts = {}) {
  if (busy) return;
  const id = ++seq;
  const source = opts.visual ? 'screen_visual' : ctx.source === 'screen' ? 'screen_ocr' : ctx.text ? 'selection' : 'typed';
  current = { id, action, text: '', input: opts.instruction && action === 'chat' ? opts.instruction : ctx.text, source };
  $('answerWrap').hidden = false; $('answer').textContent = ''; $('replace').hidden = true; $('copy').disabled = true; banner('');
  setBusy(true);
  const res = await L.act({ id, action, source, text: ctx.text, instruction: opts.instruction || '', language: lang, useImage: !!opts.visual,
    history: action === 'chat' ? convo : [] });
  if (res && res.ok === false) { setBusy(false); banner('No screenshot to analyse. Press Ctrl+Shift+S first.', 'error'); }
}

L.on('act:event', (ev) => {
  if (!current || ev.id !== current.id) return;
  if (ev.type === 'delta') { current.text += ev.t; $('answer').textContent = current.text; $('answer').scrollTop = 1e9; }
  else if (ev.type === 'done') {
    current.done = true; setBusy(false); $('copy').disabled = false;
    $('replace').hidden = !(REPLACE.has(current.action) && ctx.source === 'selection');
    renderRemain(ev.remaining); setTierBadge(ev.tier); showDebug(ev.debug);
    L.history.add({ action: current.action, input: current.input, output: current.text });
    if (current.action === 'chat') { convo.push({ role: 'user', content: current.input }, { role: 'assistant', content: current.text }); convo = convo.slice(-6); }
  } else if (ev.type === 'limit') {
    setBusy(false); $('answerWrap').hidden = true;
    const what = { text: 'text actions', shots: 'screenshots', visual: 'visual analyses' }[ev.counter] || 'actions';
    const when = ev.period === 'week' ? 'this week' : 'today';
    banner(`You've used all your ${what} ${when}.`, 'error', { label: 'See plans', fn: () => goto('plan') });
  } else if (ev.type === 'auth') { setBusy(false); gate(); }
  else if (ev.type === 'error') { setBusy(false); $('answerWrap').hidden = !current.text; banner(ev.message, 'error'); }
});

$('copy').addEventListener('click', () => { if (current) { L.copy(current.text); flash($('copy'), 'Copied'); } });
$('replace').addEventListener('click', async () => {
  const ok = await L.replace(current.text);
  if (!ok) { $('replace').hidden = true; banner('Copied. Press Ctrl+V in your app to paste.'); }
});
function flash(btn, text) { const o = btn.textContent; btn.textContent = text; setTimeout(() => { btn.textContent = o; }, 1100); }

function sendQuestion() {
  const q = $('q').value.trim();
  if (!q || busy) return;
  $('q').value = ''; autosize();
  run('chat', { instruction: q });
}
$('send').addEventListener('click', sendQuestion);
$('q').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendQuestion(); } });
function autosize() {}
$('q').addEventListener('input', autosize);

function renderRemain(rem) {
  const parts = Object.entries(rem || {}).map(([k, v]) => `${v.left} ${REMAIN_LABEL[k] || k} left`);
  $('remain').textContent = parts.join('   ');
}
function setTierBadge(tier) { $('tier').textContent = tier ? tier.charAt(0).toUpperCase() + tier.slice(1) : ''; }
async function refreshMe() {
  const r = await L.me();
  if (r.auth) return gate();
  if (r.ok) { renderRemain(r.data.remaining); setTierBadge(r.data.tier); setDevUi(!!r.data.dev); return r.data; }
  return null;
}

// ---------- context events ----------
L.on('ctx', (p) => {
  ctx = { text: p.text || '', source: p.source, confidence: p.confidence || 0, preview: p.preview || null, copyFailed: !!p.copyFailed, manual: !!p.manual };
  convo = []; current = null; setBusy(false);
  $('answerWrap').hidden = true; banner(''); showDebug(null);
  show('ask'); renderContext(); refreshMe();
  if (ctx.source === 'typed') $('q').focus();
});
L.on('shot:busy', (p) => {
  ctx = { text: '', source: 'screen', confidence: 0, preview: p.preview };
  show('ask'); renderContext(); $('answerWrap').hidden = true; showDebug(null);
});

// ---------- history ----------
const fmt = (ts) => new Date(ts).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
// Chats: each one is a conversation of up to 8 exchanges. A chat that is not full can be continued in the card.
async function renderChats() {
  const box = $('chatList'); clear(box);
  const chats = await L.chats.list();
  box.append(el('h3', { class: 'sub' }, 'Chats'));
  if (!chats.length) { box.append(el('p', { class: 'hint' }, 'No chats yet. Highlight some text and ask something.')); return; }
  chats.slice(0, 50).forEach((c) => {
    const body = el('div', { class: 'body', hidden: '' });
    const read = async () => {
      if (!body.hidden) { body.hidden = true; return; }
      const full = await L.chats.get(c.id); clear(body);
      (full ? full.messages : []).forEach((m) => {
        if (m.role === 'divider') body.append(el('div', { class: 'meta' }, `--- ${m.text} ---`));
        else body.append(el('div', {}, `${m.role === 'user' ? 'You: ' : ''}${m.role === 'user' ? (m.label || m.content) : m.content}`));
      });
      body.hidden = false;
    };
    const buttons = [el('button', { onclick: read }, 'Read')];
    if (!c.full) buttons.push(el('button', { onclick: (e) => { L.chats.resume(c.id); flash(e.target, 'Opened'); } }, 'Continue'));
    buttons.push(el('button', { onclick: async () => { await L.chats.remove(c.id); renderChats(); } }, 'Delete'));
    const rows = [el('div', { class: 'meta' }, `${fmt(c.ts)}  ${c.full ? `Full, ${c.cap} of ${c.cap}` : `${c.turns} of ${c.cap} used`}`),
      el('div', {}, c.title)];
    if (c.parentTitle) rows.push(el('div', { class: 'meta' }, `Continued from: ${c.parentTitle}`));
    box.append(el('div', {}, rows, body, el('div', { class: 'row' }, buttons)));
  });
  box.append(el('h3', { class: 'sub' }, 'All answers'));
}
async function renderHistory() {
  renderChats();
  const list = $('histList'); clear(list);
  const items = await L.history.list();
  if (!items.length) { list.append(el('p', { class: 'hint' }, 'Nothing here yet. Your answers are saved on this device only.')); return; }
  items.slice(0, 100).forEach((h) => {
    const body = el('div', { class: 'body', hidden: '' }, h.output);
    const row = el('div', {}, el('div', { class: 'meta' }, `${h.action.replace(/_/g, ' ')}  ${fmt(h.ts)}`),
      el('div', {}, h.input.slice(0, 120) + (h.input.length > 120 ? '...' : '')), body,
      el('div', { class: 'row' }, el('button', { onclick: () => { body.hidden = !body.hidden; } }, 'Show answer'),
        el('button', { onclick: (e) => { L.copy(h.output); flash(e.target, 'Copied'); } }, 'Copy')));
    list.append(row);
  });
}
$('hExport').addEventListener('click', async () => { const r = await L.history.export(); if (r.ok) flash($('hExport'), 'Saved'); });
$('hImport').addEventListener('click', async () => { const r = await L.history.import(); if (r.ok) { flash($('hImport'), `Added ${r.count}`); renderHistory(); } else if (r.error) $('revision').textContent = r.error; });
let clearArmed = false;
$('hClear').addEventListener('click', async () => {
  if (!clearArmed) { clearArmed = true; $('hClear').textContent = 'Click again to delete'; setTimeout(() => { clearArmed = false; $('hClear').textContent = 'Clear'; }, 3000); return; }
  clearArmed = false; $('hClear').textContent = 'Clear'; await L.history.clear(); renderHistory();
});
async function makePack(kind) {
  const box = $('revision'); clear(box); box.append(el('p', { class: 'hint' }, 'Building your revision pack...'));
  const r = await L.revision(kind);
  clear(box);
  if (r.auth) return gate();
  if (r.limit) { box.append(el('p', { class: 'msg error' }, "You've used all your text actions for today.")); return; }
  if (!r.ok) { box.append(el('p', { class: 'msg error' }, r.error)); return; }
  renderRemain(r.data.remaining);
  r.data.cards.forEach((c) => {
    const a = el('div', { class: 'a', hidden: '' }, kind === 'quiz' ? `Answer: ${(c.options || [])[c.answer_index] ?? ''}` : c.a);
    const card = el('div', { class: 'card' }, el('div', {}, c.q));
    if (kind === 'quiz') (c.options || []).forEach((o) => card.append(el('div', {}, el('button', { onclick: () => { a.hidden = false; } }, o))));
    else card.append(el('button', { onclick: () => { a.hidden = !a.hidden; } }, 'Show answer'));
    card.append(a); box.append(card);
  });
}
$('hCards').addEventListener('click', () => makePack('flashcards'));
$('hQuiz').addEventListener('click', () => makePack('quiz'));

// ---------- custom actions ----------
async function renderCustoms() {
  customs = await L.custom.list();
  const list = $('cList'); clear(list);
  customs.forEach((c) => list.append(el('div', {}, el('strong', {}, c.name), el('div', { class: 'hint' }, c.prompt),
    el('button', { onclick: async () => { customs = await L.custom.remove(c.id); renderCustoms(); } }, 'Delete'))));
}
$('cSave').addEventListener('click', async () => {
  const r = await L.custom.save({ name: $('cName').value, prompt: $('cPrompt').value });
  const m = $('cMsg');
  if (r.ok) { $('cName').value = ''; $('cPrompt').value = ''; m.className = 'msg'; m.textContent = 'Saved. It now appears in Ask.'; renderCustoms(); }
  else { m.className = 'msg error'; m.textContent = r.error; }
});

// ---------- plan and payments ----------
async function renderPlan() {
  const me = await refreshMe();
  $('planNow').textContent = me ? (me.tier === 'free' ? 'You are on the Free plan.'
    : `You are on ${me.tier.charAt(0).toUpperCase() + me.tier.slice(1)} until ${fmt(me.expires_at)}.`) : '';
  const r = await L.plans(); const list = $('planList'); clear(list);
  if (!r.ok) return;
  r.data.plans.forEach((p) => list.append(el('div', { class: 'plan' },
    el('div', {}, el('strong', {}, p.label), el('div', { class: 'hint' }, `KSh ${p.kes}`)),
    el('button', { class: 'primary', onclick: () => buy(p.id) }, 'Pay with M-Pesa or card'))));
}
async function buy(plan) {
  const m = $('planMsg'); m.className = 'msg'; m.textContent = 'Opening checkout in your browser...';
  const r = await L.checkout(plan);
  if (!r.ok) { m.className = 'msg error'; m.textContent = r.error; return; }
  m.textContent = 'Finish paying in your browser. This page updates by itself.';
  const before = (await refreshMe() || {}).expires_at;
  for (let i = 0; i < 45; i++) { // check every 4 s for 3 minutes
    await new Promise((res) => setTimeout(res, 4000));
    const me = await refreshMe();
    if (me && me.tier !== 'free' && me.expires_at !== before) { m.textContent = 'Payment received. Your plan is active.'; renderPlan(); return; }
  }
  m.textContent = "Still waiting. If you've paid, your plan will appear shortly.";
}
$('signout').addEventListener('click', async () => { await L.signOut(); gate(); });
$('autostart').addEventListener('change', (e) => L.settings.set({ autostart: e.target.checked }));

// ---------- dev mode (visible only when the server says dev tools are on) ----------
function setDevUi(on) {
  $('devTab').hidden = !on; $('devTag').hidden = !on;
  if (!on && !$('dev').hidden) show(HOME);
}
function showDebug(d) {
  const box = $('debug');
  if (!d) { box.hidden = true; return; }
  box.hidden = false;
  box.textContent = d.cached ? 'dev: served from cache, no AI call'
    : `dev: ${d.model}, ${d.source}, first word ${d.first_token_ms} ms, total ${d.total_ms} ms, ${d.chars} characters`;
}
function paintDev(s) {
  const lines = [`Tier: ${s.tier}${s.expires_at ? ` until ${fmt(s.expires_at)}` : ''}`, `Server: ${s.env}, fake AI ${s.fake_llm ? 'on' : 'off'}, login ${s.auth_disabled ? 'off' : 'on'}`];
  Object.entries(s.remaining || {}).forEach(([k, v]) => lines.push(`${REMAIN_LABEL[k] || k}: ${v.used} of ${v.limit} used`));
  $('devState').textContent = lines.join('\n');
  renderRemain(s.remaining); setTierBadge(s.tier);
}
async function devCall(method, route, body) {
  const m = $('devMsg'); m.className = 'msg';
  const r = await L.dev({ method, route, body });
  if (!r.ok) { m.className = 'msg error'; m.textContent = r.error; return null; }
  m.textContent = 'Done.'; paintDev(r.data); return r.data;
}
async function renderDev() {
  const plans = await L.plans();
  const sel = $('devPlan'); clear(sel);
  if (plans.ok) plans.data.plans.forEach((p) => sel.append(el('option', { value: p.id }, `${p.label} (KSh ${p.kes})`)));
  devCall('GET', '/dev/state');
}
document.querySelectorAll('[data-dev-tier]').forEach((b) => b.addEventListener('click', () => devCall('POST', '/dev/tier', { tier: b.dataset.devTier, days: 1 })));
$('devReset').addEventListener('click', () => devCall('POST', '/dev/reset-usage', {}));
$('devPay').addEventListener('click', () => devCall('POST', '/dev/simulate-payment', { plan: $('devPlan').value }));

// ---------- login ----------
async function gate() {
  const s = await L.authState();
  $('login').hidden = s.loggedIn; $('app').hidden = !s.loggedIn;
  $('signout').hidden = !s.requireLogin;
  if (s.loggedIn) { customs = await L.custom.list(); renderContext(); refreshMe(); }
}
async function auth(kind) {
  const m = $('loginMsg'); m.className = 'msg'; m.textContent = 'One moment...';
  const r = await L[kind]({ email: $('email').value.trim(), password: $('password').value });
  if (!r.ok) { m.className = 'msg error'; m.textContent = r.error; return; }
  if (kind === 'signUp' && !r.loggedIn) { m.textContent = 'Check your email to confirm your account, then sign in.'; return; }
  m.textContent = ''; $('password').value = ''; gate();
}
$('signin').addEventListener('click', () => auth('signIn'));
$('signup').addEventListener('click', () => auth('signUp'));
$('password').addEventListener('keydown', (e) => { if (e.key === 'Enter') auth('signIn'); });

// ---------- header ----------
$('close').addEventListener('click', () => L.hide());
$('pin').addEventListener('click', async (e) => { const on = e.currentTarget.getAttribute('aria-pressed') !== 'true'; e.currentTarget.setAttribute('aria-pressed', String(on)); await L.setPinned(on); });
$('theme').addEventListener('click', async () => {
  const s = await L.settings.get(); const next = { system: 'dark', dark: 'light', light: 'system' }[s.theme] || 'system';
  await L.settings.set({ theme: next }); flash($('theme'), next === 'system' ? 'Auto' : next === 'dark' ? 'Dark' : 'Light');
});

(async function init() {
  $('autostart').parentElement.hidden = L.platform !== 'win32';
  const s = await L.settings.get(); lang = s.lang || 'English'; $('autostart').checked = !!s.autostart;
  show(HOME); renderContext(); gate();
  if (MODE === 'popup') { // tell the main process how tall the card is, so the window fits its content
    let raf = 0;
    new ResizeObserver(() => { cancelAnimationFrame(raf); raf = requestAnimationFrame(() => L.resize(Math.ceil(document.body.getBoundingClientRect().height))); }).observe(document.body);
  }
})();
