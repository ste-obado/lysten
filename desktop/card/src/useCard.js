import { useCallback, useEffect, useRef, useState } from 'react';
import { LABEL, REPLACE, SIZES, toPlain } from './lib.js';

const L = window.lysten;
const EMPTY = { text: '', source: 'typed', confidence: 0, preview: null, copyFailed: false, manual: false };
const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');

function applyPrefs({ theme, textSize }) {
  const root = document.documentElement;
  if (theme === 'dark' || theme === 'light') root.dataset.theme = theme; else delete root.dataset.theme;
  root.dataset.size = textSize;
}

let wired = false; // L.on() has no "off", so the listeners are attached exactly once

export function useCard() {
  const [ctx, setCtx] = useState(EMPTY);
  const [thread, setThread] = useState([]);
  const [busy, setBusy] = useState(false);
  const [actionsOpen, setActionsOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [remaining, setRemaining] = useState(null);
  const [tier, setTier] = useState('');
  const [dev, setDev] = useState(false);
  const [debug, setDebug] = useState(null);
  const [notice, setNotice] = useState(null);
  const [loggedIn, setLoggedIn] = useState(true);
  const [customs, setCustoms] = useState([]);
  const [prefs, setPrefs] = useState({ theme: 'system', textSize: 'md', lang: 'English' });
  const [systemDark, setSystemDark] = useState(darkQuery.matches);
  const [pinned, setPinned] = useState(false);
  const [copiedKey, setCopiedKey] = useState('');
  const [focusTick, setFocusTick] = useState(0);

  // Refs hold what the long-lived event handlers need to read without going stale.
  const ctxRef = useRef(ctx); const busyRef = useRef(false); const langRef = useRef('English');
  const pinnedRef = useRef(false);
  const seq = useRef(0); const runRef = useRef(null); const lastRun = useRef(null); const convo = useRef([]);
  const undoTimer = useRef(0);

  const setBusyBoth = (v) => { busyRef.current = v; setBusy(v); };
  const patch = (id, fn) => setThread((t) => t.map((m) => (m.kind === 'ai' && m.id === id ? fn(m) : m)));
  const dropTurn = (id) => setThread((t) => t.filter((m) => m.key !== `u${id}` && m.key !== `a${id}`));
  const clearUndoTimer = () => { clearTimeout(undoTimer.current); undoTimer.current = 0; };

  // ---------- reading things from the main process ----------
  const loadPrefs = useCallback(async () => {
    const s = await L.settings.get();
    const next = { theme: s.theme || 'system', textSize: SIZES.includes(s.textSize) ? s.textSize : 'md', lang: s.lang || 'English' };
    langRef.current = next.lang; applyPrefs(next); setPrefs(next);
  }, []);

  const checkAuth = useCallback(async () => {
    const s = await L.authState();
    setLoggedIn(!!s.loggedIn);
    if (s.loggedIn) setCustoms(await L.custom.list());
    return !!s.loggedIn;
  }, []);

  const refreshMe = useCallback(async () => {
    const r = await L.me();
    if (r.auth) { setLoggedIn(false); return; }
    if (r.ok) { setRemaining(r.data.remaining); setTier(r.data.tier || ''); setDev(!!r.data.dev); }
  }, []);

  const newContext = useCallback((next) => {
    clearUndoTimer();
    if (busyRef.current && runRef.current) L.cancel(runRef.current.id);
    runRef.current = null; lastRun.current = null; convo.current = [];
    ctxRef.current = next; setCtx(next);
    setThread([]); setNotice(null); setDebug(null); setActionsOpen(false); setMoreOpen(false); setBusyBoth(false);
    setFocusTick((n) => n + 1);
    loadPrefs(); checkAuth().then((ok) => ok && refreshMe());
  }, [loadPrefs, checkAuth, refreshMe]);

  // ---------- running an action ----------
  const run = useCallback(async (action, opts = {}) => {
    if (busyRef.current) return;
    const c = ctxRef.current;
    const id = ++seq.current;
    const visual = !!opts.visual;
    const isChat = action === 'chat';
    const source = visual ? 'screen_visual' : c.source === 'screen' ? 'screen_ocr' : c.text ? 'selection' : 'typed';
    const label = isChat ? opts.instruction
      : action === 'translate' ? `Translate to ${langRef.current}`
      : opts.name || LABEL[action] || action;

    clearUndoTimer();
    lastRun.current = { action, opts, chatPushed: false };
    runRef.current = { id, action, source, text: '', input: isChat ? opts.instruction : c.text };
    setNotice(null); setDebug(null); setActionsOpen(false); // the actions row stays collapsed while an answer streams
    setThread((t) => [...t,
      { key: `u${id}`, kind: 'user', text: label },
      { key: `a${id}`, kind: 'ai', id, text: '', status: 'streaming', canReplace: REPLACE.has(action) && c.source === 'selection', canRegen: true }]);
    setBusyBoth(true);

    const res = await L.act({ id, action, source, text: c.text, instruction: opts.instruction || '', language: langRef.current,
      useImage: visual, history: isChat ? convo.current : [] });
    if (res && res.ok === false) {
      dropTurn(id); runRef.current = null; setBusyBoth(false);
      setNotice({ kind: 'error', text: 'No screenshot to analyse. Press Ctrl+Shift+S first.' });
    }
  }, []);

  const onEvent = useCallback((ev) => {
    const cur = runRef.current;
    if (!cur || ev.id !== cur.id) return; // late events from a stopped or replaced run are ignored
    if (ev.type === 'delta') {
      cur.text += ev.t; patch(cur.id, (m) => ({ ...m, text: cur.text }));
    } else if (ev.type === 'done') {
      patch(cur.id, (m) => ({ ...m, status: 'done' })); setBusyBoth(false);
      setRemaining(ev.remaining); if (ev.tier) setTier(ev.tier); setDebug(ev.debug || null);
      L.history.add({ action: cur.action, input: cur.input, output: cur.text });
      if (cur.action === 'chat') {
        convo.current = [...convo.current, { role: 'user', content: cur.input }, { role: 'assistant', content: cur.text }].slice(-6);
        if (lastRun.current) lastRun.current.chatPushed = true;
      }
    } else if (ev.type === 'limit') {
      dropTurn(cur.id); runRef.current = null; setBusyBoth(false);
      const what = { text: 'text actions', shots: 'screenshots', visual: 'visual analyses' }[ev.counter] || 'actions';
      setNotice({ kind: 'error', text: `You've used all your ${what} ${ev.period === 'week' ? 'this week' : 'today'}.`,
        action: { label: 'See plans', fn: () => L.openPanel('plan') } });
    } else if (ev.type === 'auth') {
      dropTurn(cur.id); runRef.current = null; setBusyBoth(false); checkAuth();
    } else if (ev.type === 'error') {
      runRef.current = null; setBusyBoth(false);
      if (cur.text) patch(cur.id, (m) => ({ ...m, status: 'error' })); else dropTurn(cur.id);
      setNotice({ kind: 'error', text: ev.message });
    }
  }, [checkAuth]);

  const stop = useCallback(() => {
    const cur = runRef.current;
    if (!cur || !busyRef.current) return;
    L.cancel(cur.id);
    runRef.current = null; setBusyBoth(false);
    if (cur.text) patch(cur.id, (m) => ({ ...m, status: 'stopped' })); else dropTurn(cur.id);
  }, []);

  // "Extract text (free)": the OCR text shown as an answer. No server call, so no limit is used.
  const showLocal = useCallback(() => {
    if (busyRef.current) return;
    const id = ++seq.current; setActionsOpen(false);
    setThread((t) => [...t, { key: `u${id}`, kind: 'user', text: 'Extract text' },
      { key: `a${id}`, kind: 'ai', id, text: ctxRef.current.text, status: 'done', canReplace: false, canRegen: false }]);
  }, []);

  const ask = useCallback((q) => run('chat', { instruction: q }), [run]);

  const regenerate = useCallback(() => {
    const last = lastRun.current;
    if (busyRef.current || !last) return;
    if (last.action === 'chat' && last.chatPushed) convo.current = convo.current.slice(0, -2);
    setThread((t) => { const i = t.map((m) => m.kind).lastIndexOf('user'); return i < 0 ? t : t.slice(0, i); });
    run(last.action, last.opts);
  }, [run]);

  // ---------- answer tools ----------
  const copy = useCallback((m) => {
    L.copy(toPlain(m.text)); setCopiedKey(m.key);
    setTimeout(() => setCopiedKey((k) => (k === m.key ? '' : k)), 1100);
  }, []);

  const undo = useCallback(async () => {
    clearUndoTimer(); setNotice(null);
    await L.undo(); // hides the card, then sends Ctrl+Z to the app you were in
  }, []);

  const replace = useCallback(async (m) => {
    const ok = await L.replace(toPlain(m.text));
    if (!ok) { setNotice({ kind: 'info', text: 'Copied. Press Ctrl+V in your app to paste.' }); return; }
    // The window comes back without taking focus, so Undo is one click away for a few seconds.
    setNotice({ kind: 'info', text: 'Replaced in your document.', action: { label: 'Undo', fn: undo } });
    clearUndoTimer();
    undoTimer.current = setTimeout(() => { setNotice(null); if (!pinnedRef.current) L.hide(); }, 8000);
  }, []);

  // ---------- preferences ----------
  const savePref = (patchObj) => {
    const next = { ...prefs, ...patchObj }; setPrefs(next); applyPrefs(next); L.settings.set(patchObj);
  };
  const effectiveDark = prefs.theme === 'system' ? systemDark : prefs.theme === 'dark';
  const toggleTheme = () => savePref({ theme: effectiveDark ? 'light' : 'dark' });
  const cycleSize = () => savePref({ textSize: SIZES[(SIZES.indexOf(prefs.textSize) + 1) % SIZES.length] });
  const setLang = (lang) => { langRef.current = lang; savePref({ lang }); };
  const togglePin = async () => { const on = !pinnedRef.current; pinnedRef.current = on; setPinned(on); await L.setPinned(on); };

  // ---------- wiring (once) ----------
  const handlers = useRef({});
  handlers.current = { newContext, onEvent };
  useEffect(() => {
    if (!wired) {
      wired = true;
      L.on('ctx', (p) => handlers.current.newContext({ text: p.text || '', source: p.source, confidence: p.confidence || 0,
        preview: p.preview || null, copyFailed: !!p.copyFailed, manual: !!p.manual }));
      L.on('shot:busy', (p) => { const next = { ...EMPTY, source: 'screen', preview: p.preview }; ctxRef.current = next; setCtx(next); });
      L.on('act:event', (ev) => handlers.current.onEvent(ev));
    }
    const onKey = (e) => { if (e.key === 'Escape') L.hide(); };
    const onScheme = (e) => setSystemDark(e.matches);
    document.addEventListener('keydown', onKey); darkQuery.addEventListener('change', onScheme);
    loadPrefs(); checkAuth().then((ok) => ok && refreshMe());
    // The main process sizes the popup window to the card's height.
    let raf = 0;
    const ro = new ResizeObserver(() => { cancelAnimationFrame(raf); raf = requestAnimationFrame(() => L.resize(Math.ceil(document.body.getBoundingClientRect().height))); });
    ro.observe(document.body);
    return () => { document.removeEventListener('keydown', onKey); darkQuery.removeEventListener('change', onScheme); ro.disconnect(); };
  }, [loadPrefs, checkAuth, refreshMe]);

  return {
    ctx, thread, busy, loggedIn, customs, prefs, remaining, tier, dev, debug, notice, pinned, copiedKey, focusTick,
    actionsOpen: actionsOpen && !busy, moreOpen, effectiveDark,
    toggleActions: () => { if (!busyRef.current) setActionsOpen((v) => !v); },
    toggleMore: () => setMoreOpen((v) => !v),
    run, ask, showLocal, stop, regenerate, copy, replace, undo, toggleTheme, cycleSize, setLang, togglePin,
    close: () => L.hide(), openPanel: (tab) => L.openPanel(tab),
  };
}
