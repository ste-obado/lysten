// Main window: History, My actions, Plan, Profile (and Dev when the server allows it).
// The small chat card lives in card/ and is a separate window.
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
const fmt = (ts) => new Date(ts).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
const cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : '');
const flash = (btn, text) => { const o = btn.textContent; btn.textContent = text; setTimeout(() => { btn.textContent = o; }, 1100); };
const say = (id, text, error) => { const m = $(id); m.className = error ? 'msg error' : 'msg'; m.textContent = text || ''; };

const REMAIN_LABEL = { text_day: 'Text actions today', visual_day: 'Visual analyses today', visual_week: 'Visual analyses this week' };
const LANGS = ['English', 'Kiswahili', 'French', 'Spanish', 'German', 'Arabic', 'Hindi', 'Chinese'];
const TABS = ['history', 'mine', 'plan', 'profile', 'dev'];
let customs = [];

// ---------- policy links (Privacy Policy, Terms) ----------
document.querySelectorAll('[data-legal]').forEach((b) => b.addEventListener('click', async () => {
  let ok = false;
  try { ok = await L.openLegal(b.dataset.legal); } catch { ok = false; }
  if (!ok) flash(b, 'Not set up yet'); // siteUrl is missing in config.json
}));

// ---------- navigation ----------
function show(tab) {
  if (!TABS.includes(tab)) tab = 'history';
  document.querySelectorAll('#tabs button').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === tab)));
  TABS.forEach((t) => { $(t).hidden = t !== tab; });
  $('main').scrollTop = 0;
  if (tab === 'history') renderHistory();
  if (tab === 'mine') renderCustoms();
  if (tab === 'plan') renderPlan();
  if (tab === 'profile') renderProfile();
  if (tab === 'dev') renderDev();
}
document.querySelectorAll('#tabs button').forEach((b) => b.addEventListener('click', () => show(b.dataset.tab)));
L.on('panel:tab', (t) => show(t));

// ---------- account summary ----------
let me = null;
function paintWho(auth) {
  $('whoName').textContent = (auth && auth.email) || '';
  $('whoTier').textContent = me ? `${cap(me.tier || 'free')} plan` : '';
}
async function refreshMe() {
  const r = await L.me();
  if (r.auth) { gate(); return null; }
  if (r.ok) {
    me = r.data;
    $('devTab').hidden = !me.dev;
    if (!me.dev && !$('dev').hidden) show('history');
    paintWho(await L.authState());
    return me;
  }
  return null;
}

// ---------- history ----------
async function renderChats() {
  const box = $('chatList'); clear(box);
  const chats = await L.chats.list();
  if (!chats.length) { box.append(el('p', { class: 'empty' }, 'No chats yet. Highlight some text, press the shortcut and ask something.')); return; }
  chats.slice(0, 50).forEach((c) => {
    const body = el('div', { class: 'body', hidden: '' });
    const read = async () => {
      if (!body.hidden) { body.hidden = true; return; }
      const full = await L.chats.get(c.id); clear(body);
      (full ? full.messages : []).forEach((m) => {
        if (m.role === 'divider') body.append(el('div', { class: 'meta' }, `— ${m.text} —`));
        else body.append(el('div', {}, m.role === 'user' ? `You: ${m.label || m.content}` : m.content));
      });
      body.hidden = false;
    };
    const buttons = [el('button', { class: 'ghost', onclick: read }, 'Read')];
    if (!c.full) buttons.push(el('button', { class: 'ghost', onclick: (e) => { L.chats.resume(c.id); flash(e.target, 'Opened'); } }, 'Continue'));
    buttons.push(el('button', { class: 'ghost danger', onclick: async () => { await L.chats.remove(c.id); renderChats(); } }, 'Delete'));
    const meta = `${fmt(c.ts)} · ${c.full ? 'full' : `${c.turns} of ${c.cap} exchanges`}${c.parentTitle ? ` · continued from "${c.parentTitle}"` : ''}`;
    box.append(el('div', {}, el('div', { class: 'title' }, c.title), el('div', { class: 'meta' }, meta), body, el('div', { class: 'row' }, buttons)));
  });
}
async function renderHistory() {
  renderChats();
  const list = $('histList'); clear(list);
  const items = await L.history.list();
  if (!items.length) { list.append(el('p', { class: 'empty' }, 'Nothing here yet. Answers are saved on this device only.')); return; }
  items.slice(0, 100).forEach((h) => {
    const body = el('div', { class: 'body', hidden: '' }, h.output);
    list.append(el('div', {},
      el('div', { class: 'title' }, h.input.slice(0, 110) + (h.input.length > 110 ? '…' : '')),
      el('div', { class: 'meta' }, `${cap(h.action.replace(/_/g, ' '))} · ${fmt(h.ts)}`), body,
      el('div', { class: 'row' },
        el('button', { class: 'ghost', onclick: () => { body.hidden = !body.hidden; } }, 'Show answer'),
        el('button', { class: 'ghost', onclick: (e) => { L.copy(h.output); flash(e.target, 'Copied'); } }, 'Copy'))));
  });
}
$('hMenu').addEventListener('click', (e) => {
  const open = $('hTools').hidden; $('hTools').hidden = !open; e.currentTarget.setAttribute('aria-expanded', String(open));
});
$('hExport').addEventListener('click', async () => { const r = await L.history.export(); if (r.ok) flash($('hExport'), 'Saved'); });
$('hImport').addEventListener('click', async () => {
  const r = await L.history.import();
  if (r.ok) { flash($('hImport'), `Added ${r.count}`); renderHistory(); } else if (r.error) { clear($("revision")); $("revision").append(el("p", { class: "msg error" }, r.error)); };
});
let clearArmed = false;
$('hClear').addEventListener('click', async () => {
  if (!clearArmed) { clearArmed = true; $('hClear').textContent = 'Click again to delete'; setTimeout(() => { clearArmed = false; $('hClear').textContent = 'Clear all'; }, 3000); return; }
  clearArmed = false; $('hClear').textContent = 'Clear all'; await L.history.clear(); renderHistory();
});
async function makePack(kind) {
  const box = $('revision'); clear(box); box.append(el('p', { class: 'hint' }, 'Building your revision pack…'));
  const r = await L.revision(kind);
  clear(box);
  if (r.auth) return gate();
  if (r.limit) { box.append(el('p', { class: 'msg error' }, "You've used all your text actions for today.")); return; }
  if (!r.ok) { box.append(el('p', { class: 'msg error' }, r.error)); return; }
  r.data.cards.forEach((c) => {
    const a = el('div', { class: 'a', hidden: '' }, kind === 'quiz' ? `Answer: ${(c.options || [])[c.answer_index] ?? ''}` : c.a);
    const card = el('div', { class: 'pack-card' }, el('div', {}, c.q));
    if (kind === 'quiz') (c.options || []).forEach((o) => card.append(el('button', { onclick: () => { a.hidden = false; } }, o)));
    else card.append(el('button', { onclick: () => { a.hidden = !a.hidden; } }, 'Show answer'));
    card.append(a); box.append(card);
  });
}
$('hCards').addEventListener('click', () => makePack('flashcards'));
$('hQuiz').addEventListener('click', () => makePack('quiz'));

// ---------- my actions ----------
async function renderCustoms() {
  customs = await L.custom.list();
  const list = $('cList'); clear(list);
  customs.forEach((c) => list.append(el('div', {}, el('div', { class: 'title' }, c.name), el('div', { class: 'meta' }, c.prompt),
    el('div', { class: 'row' }, el('button', { class: 'ghost danger', onclick: async () => { customs = await L.custom.remove(c.id); renderCustoms(); } }, 'Delete')))));
}
$('cSave').addEventListener('click', async () => {
  const r = await L.custom.save({ name: $('cName').value, prompt: $('cPrompt').value });
  if (r.ok) { $('cName').value = ''; $('cPrompt').value = ''; say('cMsg', 'Saved. It now appears in the chat card.'); renderCustoms(); }
  else say('cMsg', r.error, true);
});

// ---------- plan and payments ----------
async function renderPlan() {
  const data = await refreshMe();
  const now = $('planNow'); clear(now);
  if (data) {
    now.append(el('strong', {}, `${data.tier_name || cap(data.tier || 'free')} plan`));
    if (data.tier && data.tier !== 'free' && data.expires_at) now.append(el('p', { class: 'hint' }, `Active until ${fmt(data.expires_at)}`));
    // A cheaper plan that was paid for while this one is running waits here until this one ends.
    if (data.scheduled) now.append(el('p', { class: 'hint' }, `Next: ${data.scheduled.tier_name || cap(data.scheduled.tier)} starts ${fmt(data.scheduled.starts_at)}`));
  }
  const usage = $('usage'); clear(usage);
  Object.entries((data && data.remaining) || {}).forEach(([k, v]) => {
    const total = Number(v.limit) || 0;
    const left = Number(v.left) || 0;
    const row = el('div', {}, el('div', { class: 'meter-top' }, el('span', {}, REMAIN_LABEL[k] || k), el('span', {}, total ? `${left} of ${total} left` : `${left} left`)));
    if (total) {
      const bar = el('div', { class: `meter${left / total <= 0.1 ? ' low' : ''}` }, el('i', {}));
      bar.firstChild.style.width = `${Math.max(0, Math.min(100, (left / total) * 100))}%`;
      row.append(bar);
    }
    usage.append(row);
  });
  // When the server hides the exact numbers it only says how today's allowance is doing.
  if (data && data.allowance && !Object.keys(data.remaining || {}).length) {
    const words = { plenty: 'Plenty left', low: 'Running low', out: 'Used up for today' };
    usage.append(el('div', {}, el('div', { class: 'meter-top' }, el('span', {}, "Today's allowance"), el('span', { class: data.allowance === 'plenty' ? '' : 'warn' }, words[data.allowance] || ''))));
  }
  renderPayments();
  const r = await L.plans(); const list = $('planList'); clear(list);
  if (!r.ok) { list.append(el('p', { class: 'empty' }, r.error || 'Plans are unavailable right now.')); return; }
  // Ask the server what each plan would do for THIS account, so the button says the truth before any money moves.
  const quotes = await Promise.all(r.data.plans.map((p) => L.quote(p.id)));
  if (r.data.free) {
    const f = r.data.free;
    list.append(el('div', { class: 'plan' }, el('div', { class: 'plan-body' },
      el('strong', {}, f.name || 'Free'), el('div', { class: 'meta' }, 'KSh 0'), el('div', { class: 'tagline' }, f.tagline || ''),
      f.features && f.features.length ? el('ul', { class: 'feat' }, ...f.features.map((x) => el('li', {}, x))) : '')));
  }
  r.data.plans.forEach((p, i) => {
    const q = quotes[i];
    let label = 'Pay'; let note = ''; let blocked = false;
    if (q.ok) {
      const a = q.data.action;
      label = { start: 'Pay', extend: 'Renew', upgrade: 'Upgrade', schedule: 'Switch later' }[a] || 'Pay';
      if (a === 'extend') note = `Runs until ${fmt(q.data.new_expires_at)}`;
      else if (a === 'upgrade') note = `Starts now${q.data.credit_days ? `, plus ${q.data.credit_days} days for your unused time` : ''}`;
      else if (a === 'schedule') note = `Starts when your current plan ends (${fmt(q.data.starts_at)})`;
    } else if (!q.auth && !q.offline) { blocked = true; note = q.error || 'Not available right now.'; }
    const btn = el('button', { class: 'primary', onclick: () => buy(p.id) }, label);
    if (blocked) btn.disabled = true;
    // A server that hides its limits describes each plan in words (tagline, "Everything in Free, and:", a feature list).
    const price = p.per ? `KSh ${p.kes} / ${p.per}` : `KSh ${p.kes}`;
    list.append(el('div', { class: 'plan' },
      el('div', { class: 'plan-body' },
        el('strong', {}, p.tagline ? p.name || p.label : p.label), el('div', { class: 'meta' }, price),
        p.tagline ? el('div', { class: 'tagline' }, p.tagline) : '',
        p.includes ? el('div', { class: 'meta' }, p.includes) : '',
        p.features && p.features.length ? el('ul', { class: 'feat' }, ...p.features.map((f) => el('li', {}, f))) : '',
        note ? el('div', { class: `meta${blocked ? ' warn' : ''}` }, note) : ''),
      btn));
  });
  if (r.data.fine_print) list.append(el('p', { class: 'hint fine' }, r.data.fine_print));
}
// What changes when a payment lands: a renewal or upgrade moves the end date, a scheduled plan only shows up as "next".
const planSig = (m) => (m ? [m.plan, m.expires_at, m.scheduled && m.scheduled.plan].join('|') : '');
async function buy(plan) {
  say('planMsg', 'Opening checkout in your browser…');
  const r = await L.checkout(plan);
  if (!r.ok) { say('planMsg', r.error, true); return; }
  say('planMsg', 'Finish paying in your browser. This page updates by itself.');
  const before = planSig(await refreshMe());
  for (let i = 0; i < 45; i++) { // check every 4 s for 3 minutes
    await new Promise((res) => setTimeout(res, 4000));
    const now = await refreshMe();
    if (now && now.tier !== 'free' && planSig(now) !== before) {
      say('planMsg', now.scheduled && planSig(now).split('|')[2] !== before.split('|')[2] ? 'Payment received. Your new plan starts when the current one ends.' : 'Payment received. Your plan is active.');
      renderPlan(); return;
    }
  }
  say('planMsg', "Still waiting. If you've paid, your plan will appear shortly.");
}

async function renderPayments() {
  const box = $('payList'); clear(box);
  const r = await L.payments();
  if (!r.ok) { box.append(el('p', { class: 'empty' }, r.error || 'Could not load your payments.')); return; }
  if (!r.data.length) { box.append(el('p', { class: 'empty' }, 'No payments yet.')); return; }
  r.data.forEach((p) => {
    const label = p.plan_label || p.plan_name || p.label || p.plan || 'Plan';
    const amount = p.amount ?? p.kes ?? p.amount_kes;
    const when = p.paid_at || p.created_at || p.ts;
    const effect = { start: 'Started', extend: 'Renewed', upgrade: 'Upgraded', schedule: 'Scheduled', unapplied: 'Not applied' }[p.effect] || (p.status ? cap(String(p.status)) : '');
    const meta = [when ? fmt(when) : '', effect, p.refunded_at ? 'Refunded' : ''].filter(Boolean).join(' · ');
    box.append(el('div', { class: 'plan' }, el('div', {}, el('strong', {}, label), el('div', { class: 'meta' }, meta)),
      el('span', {}, amount !== undefined ? `KSh ${amount}` : '')));
  });
}

// ---------- profile and preferences ----------
async function renderProfile() {
  const auth = await L.authState();
  $('pEmail').textContent = auth.email || '';
  const paint = (s) => {
    $('pName').value = s.displayName || '';
    $('sTheme').value = s.theme || 'system';
    $('sLang').value = s.lang || 'English';
    $('sSize').value = s.textSize || 'md';
    $('sHotkey').value = prettyKey(s.hotkey || defaultHotkey);
    $('sExpand').checked = s.actionsCollapsed !== true;
    $('autostart').checked = !!s.autostart;
  };
  paint(await L.settings.get());
  $('signout').hidden = !auth.requireLogin;
  const [r, s] = await Promise.all([L.profile.get(), L.settings.pull()]); // the account copy wins
  if (r.ok && document.activeElement !== $('pName')) $('pName').value = String((r.data || {}).display_name || '').trim();
  else if (r.auth) gate();
  const keep = $('pName').value; paint(s); $('pName').value = keep;
}
$('pSave').addEventListener('click', async () => {
  const btn = $('pSave'); btn.disabled = true; say('pMsg', '');
  const r = await L.profile.save({ display_name: $('pName').value });
  btn.disabled = false;
  if (r.ok) say('pMsg', $('pName').value.trim() ? 'Saved. The chat card will greet you by this name.' : 'Name cleared.');
  else if (r.auth) gate();
  else say('pMsg', r.error || 'Could not save your profile.', true);
});
$('pName').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('pSave').click(); });
async function savePref(patch, input) {
  const r = await L.settings.set(patch);
  if (r.error) { say('sMsg', r.error, true); if (input) renderProfile(); } else say('sMsg', '');
  return r;
}
$('sTheme').addEventListener('change', (e) => savePref({ theme: e.target.value }, e.target));
$('sLang').addEventListener('change', (e) => savePref({ lang: e.target.value }, e.target));
$('sSize').addEventListener('change', (e) => savePref({ textSize: e.target.value }, e.target));
$('sExpand').addEventListener('change', (e) => savePref({ actionsCollapsed: !e.target.checked }, e.target));
$('autostart').addEventListener('change', (e) => savePref({ autostart: e.target.checked }));

// Shortcut picker: click the box, press the combination you want.
const defaultHotkey = 'CommandOrControl+Shift+Space';
const prettyKey = (a) => a.replace('CommandOrControl', L.platform === 'darwin' ? 'Cmd' : 'Ctrl').replace('Super', L.platform === 'darwin' ? 'Cmd' : 'Win');
function keyName(e) {
  if (/^Key[A-Z]$/.test(e.code)) return e.code.slice(3);
  if (/^Digit\d$/.test(e.code)) return e.code.slice(5);
  if (/^F\d{1,2}$/.test(e.code)) return e.code;
  const map = { Space: 'Space', ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right', Enter: 'Return', Tab: 'Tab', Backquote: '`', Minus: '-', Equal: '=', Comma: ',', Period: '.', Slash: '/' };
  return map[e.code] || '';
}
$('sHotkey').addEventListener('keydown', async (e) => {
  if (e.key === 'Tab') return;
  e.preventDefault();
  if (['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) return;
  const key = keyName(e);
  const mods = [e.ctrlKey && 'CommandOrControl', e.metaKey && 'Super', e.altKey && 'Alt', e.shiftKey && 'Shift'].filter(Boolean);
  if (!key || !mods.length) { say('sMsg', 'Use at least one of Ctrl, Alt or Shift together with a key.', true); return; }
  const accel = [...mods, key].join('+');
  $('sHotkey').value = prettyKey(accel);
  const r = await savePref({ hotkey: accel }, $('sHotkey'));
  if (!r.error) say('sMsg', 'Shortcut updated.');
});
$('sHotkeyReset').addEventListener('click', async () => { $('sHotkey').value = prettyKey(defaultHotkey); const r = await savePref({ hotkey: defaultHotkey }, $('sHotkey')); if (!r.error) say('sMsg', 'Shortcut reset.'); });
$('signout').addEventListener('click', async () => { await L.signOut(); me = null; gate(); });

// ---------- dev mode (visible only when the server says dev tools are on) ----------
function paintDev(s) {
  const lines = [`Tier: ${s.tier}${s.expires_at ? ` until ${fmt(s.expires_at)}` : ''}`, `Server: ${s.env}, fake AI ${s.fake_llm ? 'on' : 'off'}, login ${s.auth_disabled ? 'off' : 'on'}`];
  Object.entries(s.remaining || {}).forEach(([k, v]) => lines.push(`${REMAIN_LABEL[k] || k}: ${v.used} of ${v.limit} used`));
  $('devState').textContent = lines.join('\n');
}
async function devCall(method, route, body) {
  const r = await L.dev({ method, route, body });
  if (!r.ok) { say('devMsg', r.error, true); return null; }
  say('devMsg', 'Done.'); paintDev(r.data); return r.data;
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

// ---------- sign in ----------
async function gate() {
  const s = await L.authState();
  $('login').hidden = s.loggedIn; $('shell').hidden = !s.loggedIn;
  if (s.loggedIn) { paintWho(s); refreshMe(); show(document.querySelector('#tabs [aria-selected="true"]').dataset.tab); }
}
// Three steps share the sign-in screen: the form, the 6-digit code from the email, and (after a reset) a new password.
const STEPS = { loginForm: $('loginForm'), codeForm: $('codeForm'), newPassForm: $('newPassForm') };
const step = (name) => {
  Object.entries(STEPS).forEach(([k, f]) => { f.hidden = k !== name; });
  const first = STEPS[name].querySelector('input'); if (first) first.focus();
};
const CODE_LENGTH = 6; // keep equal to "Email OTP length" in the Supabase Auth settings
const COOLDOWN = 60; // seconds before a new code can be requested
let pending = null; // { email, type: 'signup' | 'recovery' }
let waitLeft = 0, waitTimer = null;

function paintWait() {
  const b = $('codeResend');
  b.disabled = waitLeft > 0;
  b.textContent = waitLeft > 0 ? `Send a new code in ${waitLeft}s` : 'Send a new code';
}
function startWait() {
  clearInterval(waitTimer); waitLeft = COOLDOWN; paintWait();
  waitTimer = setInterval(() => { waitLeft -= 1; paintWait(); if (waitLeft <= 0) clearInterval(waitTimer); }, 1000);
}
function openCode(email, type, note) {
  pending = { email, type };
  const what = type === 'recovery' ? 'to reset your password' : 'to confirm your account';
  $('codeHint').textContent = `Enter the 6-digit code we sent ${what}. Sent to ${email}. No email? Check spam.`;
  $('code').value = ''; say('codeMsg', note || '', !!note);
  step('codeForm'); startWait();
}

async function auth(kind) {
  const email = $('email').value.trim();
  say('loginMsg', 'One moment…');
  const r = await L[kind]({ email, password: $('password').value });
  if (!r.ok) {
    if (r.unconfirmed) { // signed up earlier but never entered the code: send a fresh one
      const s = await L.sendCode({ email, type: 'signup' });
      say('loginMsg', ''); openCode(email, 'signup', s.ok ? '' : s.error); return;
    }
    say('loginMsg', r.error, true); return;
  }
  if (kind === 'signUp' && !r.loggedIn) { say('loginMsg', ''); openCode(email, 'signup'); return; }
  say('loginMsg', ''); $('password').value = ''; gate();
}
$('loginForm').addEventListener('submit', (e) => { e.preventDefault(); auth('signIn'); });
$('signup').addEventListener('click', () => auth('signUp'));

$('forgot').addEventListener('click', async () => {
  const email = $('email').value.trim();
  if (!email) { say('loginMsg', 'Type your email above first.', true); $('email').focus(); return; }
  say('loginMsg', 'One moment…');
  const r = await L.sendCode({ email, type: 'recovery' });
  if (!r.ok) { say('loginMsg', r.error, true); return; }
  say('loginMsg', ''); openCode(email, 'recovery');
});

async function submitCode() {
  const code = $('code').value.replace(/\D/g, '');
  if (code.length !== CODE_LENGTH || !pending) return;
  $('code').disabled = true; say('codeMsg', 'Checking…');
  const r = await L.verifyCode({ email: pending.email, code, type: pending.type });
  $('code').disabled = false;
  if (!r.ok) { say('codeMsg', r.error, true); $('code').value = ''; $('code').focus(); return; }
  say('codeMsg', '');
  if (r.recovery) { $('newPassword').value = ''; say('newPassMsg', ''); step('newPassForm'); return; }
  $('password').value = ''; step('loginForm'); gate();
}
$('codeForm').addEventListener('submit', (e) => { e.preventDefault(); submitCode(); });
$('code').addEventListener('input', () => { // paste "123 456" works: keep digits only, submit at 6
  const d = $('code').value.replace(/\D/g, '').slice(0, CODE_LENGTH);
  $('code').value = d; if (d.length === CODE_LENGTH) submitCode();
});
$('codeResend').addEventListener('click', async () => {
  if (!pending) return;
  const r = await L.sendCode(pending);
  if (!r.ok) { say('codeMsg', r.error, true); return; }
  say('codeMsg', 'New code sent. Older codes no longer work.'); startWait();
});
$('codeBack').addEventListener('click', () => { L.cancelRecovery(); pending = null; clearInterval(waitTimer); step('loginForm'); });

$('newPassForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  say('newPassMsg', 'Saving…');
  const r = await L.setPassword({ password: $('newPassword').value });
  if (!r.ok) { say('newPassMsg', r.error, true); return; }
  $('newPassword').value = ''; say('newPassMsg', ''); pending = null; step('loginForm'); gate();
});
$('newPassBack').addEventListener('click', () => { L.cancelRecovery(); pending = null; step('loginForm'); });

(async function init() {
  LANGS.forEach((n) => $('sLang').append(el('option', { value: n }, n)));
  $('autostartRow').hidden = L.platform !== 'win32';
  gate();
})();
