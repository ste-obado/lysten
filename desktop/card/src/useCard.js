import { useCallback, useEffect, useRef, useState } from 'react';
import { BUSY_RETRY_MS, CHAT_CAP, CHIP_ASK, IDLE_MS, LABEL, REPLACE, SIZES, TEXT_MAX, fileRequest, oneLine, ocrIsWeak, planChat, toPlain, VISUAL_WORDS } from './lib.js';
import { addSelection, kindOf, labelOf, resolve, selTag, selectionPayload } from './context.js';

const L = window.lysten;
const chatRecord = (ch) => ({ id: ch.id, created: ch.created, title: ch.title, source: ch.source, parentId: ch.parentId, turns: ch.turns, cap: CHAT_CAP,
  full: ch.full, messages: ch.messages, selections: ch.selections, activeSel: ch.activeSel, focusSel: ch.focusSel });
// "there is no choice like that", "it is wrong", "where did this come from": the answer built on OCR text was not right, so look at the picture.
const NEGATIVE = /\b(wrong|incorrect|misread|mistake|no (?:such|choice|option|answer)|there (?:is|are) no|not (?:right|correct|there|among|an? (?:option|choice|answer))|isn'?t (?:there|an? (?:option|choice|answer))|where did (?:this|that|it) come from|doesn'?t match|not what)\b/i;
const NO_IMAGE = 'That screenshot had no readable text, and its image is not available any more. Press Ctrl+Shift+S to capture it again.';
const EMPTY = { text: '', source: 'typed', confidence: 0, preview: null, copyFailed: false, manual: false };
const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');

function applyPrefs({ theme, textSize }) {
  const root = document.documentElement;
  if (theme === 'dark' || theme === 'light') root.dataset.theme = theme; else delete root.dataset.theme;
  root.dataset.size = textSize;
}

const newId = () => `${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
// carry = the last two exchanges of the chat this one continues. They go to the model but are not shown or counted.
const freshChat = (parent) => ({
  id: newId(), created: Date.now(), last: Date.now(), parentId: parent ? parent.id : undefined, title: '', source: '', turns: 0, full: false,
  // Every highlight of THIS conversation. A linked continuation keeps them; any other new chat starts empty (no leaking between chats).
  selections: parent ? (parent.selections || []).slice() : [], activeSel: parent ? parent.activeSel || null : null, focusSel: parent ? parent.focusSel || null : null,
  carry: parent ? parent.messages.filter((m) => m.role !== 'divider').slice(-4).map(({ role, content }) => ({ role, content, carry: true })) : [],
  messages: parent ? [{ role: 'divider', text: `Continued from: ${parent.title || 'previous chat'}`, link: parent.id }] : [],
});
// using = which highlights a question was about; only worth showing once the chat has more than one.
const usingOf = (m, sels) => (sels.length > 1 && m.sel && m.sel.length ? selTag(sels, m.sel) : '');
const threadOf = (messages, sels = []) => messages.map((m, i) => (m.role === 'divider' ? { key: `r${i}`, kind: 'divider', text: m.text, link: m.link }
  : m.role === 'user' ? { key: `r${i}`, kind: 'user', text: m.label || m.content, using: usingOf(m, sels) }
  : { key: `r${i}`, kind: 'ai', id: -1 - i, text: m.content, status: 'done', canReplace: false, canRegen: false }));

let wired = false; // L.on() has no "off", so the listeners are attached exactly once

export function useCard() {
  const [ctx, setCtx] = useState(EMPTY);
  const [thread, setThread] = useState([]);
  const [busy, setBusy] = useState(false);
  const [actionsOpen, setActionsOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [editing, setEditing] = useState(false); // managing the actions list (remove / restore)
  const [remaining, setRemaining] = useState(null);
  const [tier, setTier] = useState('');
  const [dev, setDev] = useState(false);
  const [debug, setDebug] = useState(null);
  const [notice, setNotice] = useState(null);
  const [loggedIn, setLoggedIn] = useState(true);
  const [customs, setCustoms] = useState([]);
  const [prefs, setPrefs] = useState({ theme: 'system', textSize: 'md', lang: 'English', hiddenActions: [] });
  const [name, setName] = useState('');
  const [systemDark, setSystemDark] = useState(darkQuery.matches);
  const [pinned, setPinned] = useState(false);
  const [copiedKey, setCopiedKey] = useState('');
  const [focusTick, setFocusTick] = useState(0);
  const [savedChats, setSavedChats] = useState([]);
  const [chatPanelOpen, setChatPanelOpen] = useState(false);
  const [chatQuery, setChatQuery] = useState('');
  const [sels, setSels] = useState({ list: [], active: null }); // the selections of the chat on screen (the list lives in chat.current)
  const [selPanelOpen, setSelPanelOpen] = useState(false);

  // Refs hold what the long-lived event handlers need to read without going stale.
  const ctxRef = useRef(ctx); const busyRef = useRef(false); const langRef = useRef('English');
  const pinnedRef = useRef(false);
  const analysedRef = useRef(new Set()); // screenshots (selection ids) that have already had an image analysis: the allowance is not spent on them again
  const trustedRef = useRef(new Set());  // screenshots whose text is now the vision model's own transcript, not OCR
  const shotsRef = useRef(new Map()); // selection id -> { shotId, confidence, preview } for screenshots whose image main.js still holds (RAM, this session)
  const seq = useRef(0); const runRef = useRef(null); const lastRun = useRef(null);
  const chat = useRef(freshChat()); // the conversation the card is showing
  // Used for pasted text only; typed questions pick their own context (see context.js).
  const convoOf = () => [...chat.current.carry, ...chat.current.messages.filter((m) => m.role !== 'divider' && !m.local)].map(({ role, content }) => ({ role, content })).slice(-6);
  const syncSels = () => setSels({ list: chat.current.selections.slice(), active: chat.current.activeSel });
  const startChat = (parent) => { chat.current = freshChat(parent); setThread(threadOf(chat.current.messages, chat.current.selections)); setSelPanelOpen(false); syncSels(); };
  // Remember a highlight in the chat on screen. Never replaces an earlier one; the newest becomes active and the topic of conversation.
  const registerSelection = (c) => {
    const ch = chat.current;
    const r = addSelection(ch.selections, c);
    if (!r.sel) return c;
    ch.selections = r.list; ch.activeSel = r.sel.id; ch.focusSel = r.sel.id; syncSels();
    if (c.source === 'screen' && c.shotId) shotsRef.current.set(r.sel.id, { shotId: c.shotId, confidence: c.confidence, preview: c.preview });
    return { ...c, selId: r.sel.id };
  };
  const rollNeeded = () => { const c = chat.current; return c.turns > 0 && (c.full || Date.now() - c.last > IDLE_MS); };
  const undoTimer = useRef(0);
  const saveDocRef = useRef(() => {});

  const setBusyBoth = (v) => { busyRef.current = v; setBusy(v); };
  const patch = (id, fn) => setThread((t) => t.map((m) => (m.kind === 'ai' && m.id === id ? fn(m) : m)));
  const dropTurn = (id) => setThread((t) => t.filter((m) => m.key !== `u${id}` && m.key !== `a${id}`));
  const clearUndoTimer = () => { clearTimeout(undoTimer.current); undoTimer.current = 0; };

  // ---------- reading things from the main process ----------
  // openIfContent: a new highlight or screenshot just arrived, so show the actions (unless the user switched that off in Settings).
  const loadPrefs = useCallback(async (openIfContent = false) => {
    const s = await L.settings.get();
    const next = { theme: s.theme || 'system', textSize: SIZES.includes(s.textSize) ? s.textSize : 'md', lang: s.lang || 'English',
      hiddenActions: Array.isArray(s.hiddenActions) ? s.hiddenActions.filter((x) => typeof x === 'string').slice(0, 60) : [] };
    langRef.current = next.lang; applyPrefs(next); setPrefs(next);
    // Open by default: the point of a highlight or screenshot is to pick an action. Only an explicit "collapsed" in Settings keeps it shut.
    if (!busyRef.current) setActionsOpen(s.actionsCollapsed === false || (openIfContent && s.actionsCollapsed !== true));
    setName(String(s.displayName || '').trim().split(/\s+/)[0] || ''); // first name only, for the greeting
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
    runRef.current = null; lastRun.current = null;
    const prev = ctxRef.current;
    const c = chat.current;
    if (rollNeeded()) startChat(c.full ? c : null);          // full -> a linked chat; idle -> a fresh one
    else if (c.turns === 0) setThread(threadOf(c.messages, c.selections)); // nothing worth keeping yet
    else if (next.text !== prev.text || next.source !== prev.source) { // same chat, new selection
      const text = oneLine(next.text).slice(0, 80) || (next.source === 'screen' ? 'Screenshot' : '');
      if (text) { c.messages.push({ role: 'divider', text }); setThread((t) => [...t, { key: `d${++seq.current}`, kind: 'divider', text }]); }
    }
    const kept = registerSelection(next); // into whichever chat is on screen now
    ctxRef.current = kept; setCtx(kept);
    setSelPanelOpen(false);
    setNotice(null); setDebug(null); setActionsOpen(false); setMoreOpen(false); setEditing(false); setBusyBoth(false);
    setFocusTick((n) => n + 1);
    loadPrefs(!!kept.text.trim() || kept.source === 'screen'); checkAuth().then((ok) => ok && refreshMe());
  }, [loadPrefs, checkAuth, refreshMe]);

  // A question about the highlights themselves is answered here: instant, no model call, no limit used.
  const answerLocally = (id, label, res) => {
    const ch = chat.current;
    if (res.targets.length) ch.focusSel = res.targets[res.targets.length - 1].id;
    ch.messages.push({ role: 'user', label, content: label, local: true, sel: [] }, { role: 'assistant', content: res.answer, local: true, sel: [] });
    ch.last = Date.now();
    if (ch.turns > 0) L.chats.save(chatRecord(ch)).then(() => L.chats.list()).then(setSavedChats);
    setNotice(null); setDebug(null); setActionsOpen(false);
    setThread((t) => [...t, { key: `u${id}`, kind: 'user', text: label },
      { key: `a${id}`, kind: 'ai', id, text: res.answer, status: 'done', canReplace: false, canRegen: false }]);
  };

  // ---------- running an action ----------
  const run = useCallback(async (action, opts = {}) => {
    if (busyRef.current) return;
    let c = ctxRef.current;
    // A text action (Explain, Summarize, a custom "just give the answer"...) on a screenshot with no usable text runs as a chat question about
    // it. That path sends the image once, and later questions about the same screenshot reuse what the model read, so it costs nothing extra.
    if (action !== 'chat' && !opts.visual && !opts.forceText && c.source === 'screen' && c.shotId && ocrIsWeak(c)) {
      const instruction = action === 'custom' ? opts.instruction : action === 'translate' ? `Translate this into ${langRef.current}` : (CHIP_ASK[action] || `${LABEL[action] || action} this`);
      return run('chat', { instruction, name: opts.name });
    }
    const id = ++seq.current;
    const isChat = action === 'chat';
    clearUndoTimer();
    if (rollNeeded()) { // a long pause or a full chat: the next message starts a new chat. The highlight still on the card goes with it.
      startChat(chat.current.full ? chat.current : null);
      if ((c.text.trim() || c.source === 'screen') && !chat.current.selections.length) { c = registerSelection(c); ctxRef.current = c; setCtx(c); }
    }
    let plan = isChat ? planChat(c, opts.instruction || '') : null; // how a typed message is sent (see lib.js)
    let res = null; let visualShot = null; let autoVisual = false;
    if (opts.forceText && plan) plan = { ...plan, visual: false };
    if (opts.forceImage && plan && c.source === 'screen') plan = { ...plan, visual: true }; // the text model said the OCR text is unusable
    if (isChat && !plan.pasted) {
      // Which highlight(s) is this about, and which earlier messages are worth sending? (context.js)
      const ch = chat.current;
      res = resolve(plan.instruction, { selections: ch.selections, activeId: ch.activeSel, focusId: ch.focusSel, messages: [...ch.carry, ...ch.messages] });
      if (res.intent === 'local') { answerLocally(id, plan.label, res); return; }
      if (res.targets.length) ch.focusSel = res.targets[res.targets.length - 1].id;
      if (ch.selections.length) {
        // One screenshot picked: send its image when OCR is under 90% or the question is about the picture itself. Any screenshot
        // main.js still remembers works, not only the newest one. Several picked at once go as text.
        const only = res.targets.length === 1 ? res.targets[0] : null;
        const sh = only ? shotsRef.current.get(only.id) : null;
        // The image costs an image analysis, so it goes once per screenshot: when OCR is under 90%, or when the user says the OCR-based answer was wrong.
        // After that the vision model's transcript (or the OCR text) is used, unless the question is about the picture itself.
        const trusted = !!sh && trustedRef.current.has(only.id);
        const done = !!sh && analysedRef.current.has(only.id);
        const usable = !!sh && (trusted || only.text.trim().length >= 15);
        const weak = !!sh && !trusted && ocrIsWeak({ text: only.text, confidence: sh.confidence });
        const asked = !!sh && (VISUAL_WORDS.test(plan.instruction) || !!opts.forceImage);
        const lastAns = sh ? [...ch.messages].reverse().find((x) => x.role === 'assistant' && Array.isArray(x.sel) && x.sel.includes(only.id)) : null;
        const negative = !!sh && NEGATIVE.test(plan.instruction) && !(lastAns && lastAns.via === 'image');
        if (sh && !opts.forceText && (asked || !usable || (!done && (weak || negative)))) {
          visualShot = sh; autoVisual = weak && usable && !asked && !negative; // only a weak-OCR first look can fall back to the OCR text
        }
        plan = { ...plan, text: selectionPayload(res.targets, ch.selections), visual: !!visualShot };
        if (res.targets.length && !plan.visual && res.targets.every((t) => !t.text.trim())) { answerLocally(id, plan.label, { ...res, answer: NO_IMAGE }); return; }
      }
    }
    const visual = isChat ? plan.visual : !!opts.visual;
    const usesScreen = res && res.targets.length ? res.targets.some((t) => t.source === 'screen') : c.source === 'screen';
    const source = visual ? 'screen_visual' : plan && plan.pasted ? 'typed'
      : isChat ? (plan.text ? (usesScreen ? 'screen_ocr' : 'selection') : 'typed')
      : c.source === 'screen' ? 'screen_ocr' : c.text ? 'selection' : 'typed';
    const label = isChat ? plan.label
      : action === 'translate' ? `Translate to ${langRef.current}`
      : opts.name || LABEL[action] || action;
    const selIds = res ? res.targets.map((t) => t.id) : (c.selId ? [c.selId] : []);
    const file = isChat ? fileRequest(opts.instruction) : null;

    if (chat.current.turns === 0 && !chat.current.title) {
      chat.current.title = (isChat ? label : `${label}: ${oneLine(c.text)}`).slice(0, 60);
      chat.current.source = c.text.slice(0, 300);
    }
    lastRun.current = { action, opts, pushed: false };
    runRef.current = { id, action, source, label, text: '', input: isChat ? opts.instruction : c.text, file, sel: selIds, textFallback: visual && autoVisual, visual, visualSel: visualShot ? res.targets[0].id : null };
    setNotice(plan && plan.cut ? { kind: 'info', text: `Only the first ${TEXT_MAX} characters were used.` } : opts.note ? { kind: 'info', text: opts.note } : null);
    setDebug(null); setActionsOpen(false); // the actions row stays collapsed while an answer streams
    setThread((t) => [...t,
      { key: `u${id}`, kind: 'user', text: label, using: usingOf({ sel: selIds }, chat.current.selections), image: !!visual },
      { key: `a${id}`, kind: 'ai', id, text: '', status: 'streaming', canReplace: REPLACE.has(action) && c.source === 'selection', canRegen: true }]);
    setBusyBoth(true);

    const res2 = await L.act({ id, action, source, doc: !!file, text: isChat ? plan.text : c.text, instruction: isChat ? plan.instruction : opts.instruction || '',
      language: langRef.current, useImage: visual, shotId: visual ? (visualShot ? visualShot.shotId : c.shotId) : undefined, history: isChat ? (res ? res.history : convoOf()) : [] });
    if (res2 && res2.ok === false) {
      dropTurn(id); runRef.current = null; setBusyBoth(false);
      setNotice({ kind: 'error', text: 'No screenshot to analyse. Press Ctrl+Shift+S first.' });
    }
  }, []);

  // The text model answered NEED_IMAGE (garbled, cut off, options or table missing): ask the same question again with the screenshot, once.
  const retryBusy = useRef(null);
  retryBusy.current = (last) => run(last.action, { ...(last.opts || {}), retried: true, note: 'Trying again…' });
  const rerunWithImage = useRef(null);
  rerunWithImage.current = (instruction) => run('chat', { instruction, forceImage: true,
    note: 'The text read from your screen was incomplete, so Lysten used the screenshot itself.' });

  const rerunAsText = useRef(null);
  rerunAsText.current = (instruction) => run('chat', { instruction, forceText: true,
    note: 'Your image analysis allowance is used up, so this was answered from the text read on your screen. It may miss some words.' });

  const onEvent = useCallback((ev) => {
    const cur = runRef.current;
    if (!cur || ev.id !== cur.id) return; // late events from a stopped or replaced run are ignored
    if (ev.type === 'delta') {
      cur.text += ev.t; patch(cur.id, (m) => ({ ...m, text: cur.text }));
    } else if (ev.type === 'phase') {
      patch(cur.id, (m) => ({ ...m, phase: ev.phase }));
    } else if (ev.type === 'queued') {
      patch(cur.id, (m) => ({ ...m, phase: 'queued', wait: ev.wait })); // the AI is busy: you are in line
    } else if (ev.type === 'screen_text') {
      // What the vision model read in the screenshot. It replaces the OCR text from now on, so later questions need no new image.
      const ch = chat.current; const sel = cur.visualSel && ch.selections.find((x) => x.id === cur.visualSel);
      if (sel && typeof ev.text === 'string' && ev.text.trim()) {
        sel.text = ev.text.slice(0, 12000); sel.kind = kindOf(sel.text); sel.label = labelOf(sel.text, sel.kind);
        trustedRef.current.add(sel.id); analysedRef.current.add(sel.id); syncSels();
        if (ctxRef.current.selId === sel.id) { ctxRef.current = { ...ctxRef.current, text: sel.text }; setCtx(ctxRef.current); }
      }
    } else if (ev.type === 'done') {
      patch(cur.id, (m) => ({ ...m, status: 'done' })); setBusyBoth(false);
      if (cur.file && cur.text.trim()) saveDocRef.current(cur.file, cur.text); // they asked for a PDF/Word file: open Save
      setRemaining(ev.remaining); if (ev.tier) setTier(ev.tier); setDebug(ev.debug || null);
      if (ev.truncated) setNotice({ kind: 'info', text: 'The answer was cut off. Type "continue" to get the rest.' });
      L.history.add({ action: cur.action, input: cur.input, output: cur.text });
      const ch = chat.current;
      ch.messages.push({ role: 'user', label: cur.label, content: cur.action === 'chat' ? cur.input : `[${cur.label}] ${oneLine(cur.input).slice(0, 500)}`, sel: cur.sel },
        { role: 'assistant', content: cur.text, sel: cur.sel, via: cur.visual ? 'image' : 'text' });
      if (cur.visual && cur.visualSel) analysedRef.current.add(cur.visualSel);
      ch.turns += 1; ch.last = Date.now(); ch.full = ch.turns >= CHAT_CAP;
      if (lastRun.current) lastRun.current.pushed = true;
      L.chats.save(chatRecord(ch)).then(() => L.chats.list()).then(setSavedChats);
      if (ch.full) setNotice({ kind: 'info', text: `This chat is full (${CHAT_CAP} exchanges). Your next message starts a linked chat.` });
    } else if (ev.type === 'need_image') {
      dropTurn(cur.id); runRef.current = null; setBusyBoth(false);
      if (cur.action === 'chat' && !cur.visual) setTimeout(() => rerunWithImage.current(cur.input), 0);
    } else if (ev.type === 'limit') {
      dropTurn(cur.id); runRef.current = null; setBusyBoth(false);
      // The image was chosen only because OCR was under 90%, and the image allowance is used up: answer from the OCR text instead of stopping.
      if (ev.counter === 'visual' && cur.textFallback && cur.action === 'chat') { setTimeout(() => rerunAsText.current(cur.input), 0); return; }
      const what = { text: 'text actions', shots: 'screenshots', visual: 'visual analyses' }[ev.counter] || 'actions';
      const text = ev.counter === 'tokens' ? "You've reached today's AI allowance. It resets tomorrow."
        : `You've used all your ${what} ${ev.period === 'week' ? 'this week' : 'today'}.`;
      setNotice({ kind: 'error', text,
        action: { label: 'See plans', fn: () => L.openPanel('plan') } });
    } else if (ev.type === 'auth') {
      dropTurn(cur.id); runRef.current = null; setBusyBoth(false); checkAuth();
    } else if (ev.type === 'error') {
      // The AI was too busy even after a wait in line: ask again once, a few seconds later, instead of making the user do it.
      const last = lastRun.current;
      if ((ev.kind === 'rate' || ev.kind === 'busy') && !cur.text && last && !(last.opts && last.opts.retried)) {
        dropTurn(cur.id); runRef.current = null; setBusyBoth(false);
        setNotice({ kind: 'info', text: 'In line, retrying…' });
        setTimeout(() => { if (!busyRef.current && lastRun.current === last) retryBusy.current(last); }, BUSY_RETRY_MS); // not if you started something else meanwhile
        return;
      }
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

  // Privacy Policy / Terms open on the website (siteUrl in config.json).
  const openLegal = useCallback(async (page) => {
    let ok = false;
    try { ok = await L.openLegal?.(page); } catch { ok = false; }
    if (!ok) setNotice({ kind: 'info', text: 'The policy page address is not set up yet.' });
  }, []);

  const regenerate = useCallback(() => {
    const last = lastRun.current;
    if (busyRef.current || !last) return;
    if (last.pushed) { // forget the exchange being redone
      const ch = chat.current; const i = ch.messages.map((m) => m.role).lastIndexOf('assistant');
      if (i > 0) { ch.messages.splice(i - 1, 2); ch.turns = Math.max(0, ch.turns - 1); ch.full = false; }
    }
    chat.current.last = Date.now();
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

  // Word / PDF: built on this computer, so it needs no server call and uses none of the daily limit.
  const saveDoc = useCallback(async (format, text) => {
    const r = await L.docSave({ format, text });
    if (r.canceled) return;
    if (!r.ok) { setNotice({ kind: 'error', text: r.error || 'Could not save the file.' }); return; }
    clearUndoTimer();
    setNotice({ kind: 'info', text: `Saved ${r.path.split(/[\\/]/).pop()}`, action: { label: 'Show', fn: () => L.docShow(r.path) } });
  }, []);

  saveDocRef.current = saveDoc;

  // ---------- conversation management ----------
  const refreshChats = useCallback(async () => {
    try { setSavedChats(await L.chats.list()); }
    catch { setNotice({ kind: 'error', text: 'Could not load recent conversations.' }); }
  }, []);

  const newConversation = useCallback(async () => {
    if (busyRef.current) stop();
    const current = chat.current;
    if (current.turns > 0 && current.messages.length) {
      await L.chats.save({ ...chatRecord(current), title: current.title || 'New conversation' });
    }
    startChat(null);
    // A new chat starts with an empty highlight list. Only what the card shows right now comes along, as it always did.
    if (ctxRef.current.text.trim() || ctxRef.current.source === 'screen') { const kept = registerSelection(ctxRef.current); ctxRef.current = kept; setCtx(kept); }
    setThread([]); setNotice(null); setDebug(null); setChatPanelOpen(false); setChatQuery('');
    setActionsOpen(false); setMoreOpen(false); setBusyBoth(false); setFocusTick((n) => n + 1);
    await refreshChats();
  }, [refreshChats, stop]);

  const renameConversation = useCallback(async (id) => {
    const saved = await L.chats.get(id);
    if (!saved) return;
    const title = window.prompt('Rename conversation', saved.title || 'Conversation');
    if (title === null) return;
    const clean = title.trim().slice(0, 80);
    if (!clean) { setNotice({ kind: 'error', text: 'A conversation name cannot be empty.' }); return; }
    await L.chats.save({ ...saved, title: clean });
    if (chat.current.id === id) chat.current.title = clean;
    await refreshChats();
  }, [refreshChats]);

  const deleteConversation = useCallback(async (id) => {
    const item = savedChats.find((c) => c.id === id);
    if (!window.confirm(`Delete "${item?.title || 'this conversation'}"? This cannot be undone.`)) return;
    await L.chats.remove(id);
    if (chat.current.id === id) {
      startChat(null); setThread([]); setNotice(null); setDebug(null);
    }
    await refreshChats();
  }, [savedChats, refreshChats]);

  const openChatPanel = useCallback(async () => {
    if (!chatPanelOpen) await refreshChats();
    setChatPanelOpen((v) => !v);
  }, [chatPanelOpen, refreshChats]);

  const resumeConversation = useCallback(async (id) => {
    const ok = await L.chats.resume(id);
    if (!ok) setNotice({ kind: 'error', text: 'That conversation could not be opened.' });
    setChatPanelOpen(false);
  }, []);

  // Pick an earlier highlight from the list: it becomes the active one and the topic, with no need to select it again.
  const activateSelection = useCallback((id) => {
    if (busyRef.current) return;
    const ch = chat.current; const sel = ch.selections.find((x) => x.id === id);
    if (!sel) return;
    ch.activeSel = id; ch.focusSel = id;
    // A screenshot whose image main.js still holds keeps it (its question can be sent with the image again). Anything else is 'resumed':
    // Replace and image analysis need the picture, which is gone after a restart, after 6 newer screenshots or "clear history".
    const sh = shotsRef.current.get(id);
    const next = sh ? { ...EMPTY, text: sel.text, source: 'screen', confidence: sh.confidence, preview: sh.preview, shotId: sh.shotId, selId: id }
      : { ...EMPTY, text: sel.text, source: 'resumed', selId: id };
    ctxRef.current = next; setCtx(next);
    setNotice(!sh && !sel.text.trim() ? { kind: 'info', text: NO_IMAGE } : null);
    if (ch.turns > 0) {
      const text = `Now using: ${sel.label}`.slice(0, 100);
      ch.messages.push({ role: 'divider', text }); setThread((t) => [...t, { key: `d${++seq.current}`, kind: 'divider', text }]);
    }
    syncSels(); setSelPanelOpen(false); setActionsOpen(false); setFocusTick((n) => n + 1);
  }, []);

  // ---------- preferences ----------
  const savePref = (patchObj) => {
    const next = { ...prefs, ...patchObj }; setPrefs(next); applyPrefs(next); L.settings.set(patchObj);
  };
  const effectiveDark = prefs.theme === 'system' ? systemDark : prefs.theme === 'dark';
  const toggleTheme = () => savePref({ theme: effectiveDark ? 'light' : 'dark' });
  const cycleSize = () => savePref({ textSize: SIZES[(SIZES.indexOf(prefs.textSize) + 1) % SIZES.length] });
  const setLang = (lang) => { langRef.current = lang; savePref({ lang }); };
  // Removing a built-in action only hides it (its id is kept), so Restore defaults brings everything back.
  const hideAction = (id) => { if (!(prefs.hiddenActions || []).includes(id)) savePref({ hiddenActions: [...(prefs.hiddenActions || []), id] }); };
  const restoreActions = () => savePref({ hiddenActions: [] });
  const removeCustom = async (id) => {
    const item = customs.find((c) => c.id === id);
    if (!window.confirm(`Delete your action "${item?.name || 'this action'}"? This cannot be undone.`)) return;
    setCustoms(await L.custom.remove(id));
  };
  const togglePin = async () => { const on = !pinnedRef.current; pinnedRef.current = on; setPinned(on); await L.setPinned(on); };

  // Continue a saved chat (from History). It keeps its own selected text but cannot replace text in another app.
  const resume = useCallback((saved) => {
    clearUndoTimer();
    if (busyRef.current && runRef.current) L.cancel(runRef.current.id);
    runRef.current = null; lastRun.current = null;
    const list = saved.selections || [];
    chat.current = { ...saved, selections: list, activeSel: saved.activeSel || null, focusSel: saved.focusSel || null, last: Date.now(), carry: [] };
    const act = list.find((x) => x.id === saved.activeSel) || list[list.length - 1];
    const next = { ...EMPTY, text: act ? act.text : saved.source || '', source: 'resumed', selId: act ? act.id : undefined };
    ctxRef.current = next; setCtx(next);
    syncSels(); setSelPanelOpen(false);
    setThread(threadOf(saved.messages, list)); setChatPanelOpen(false); refreshChats(); setNotice(null); setDebug(null); setActionsOpen(false); setMoreOpen(false); setBusyBoth(false);
    setFocusTick((n) => n + 1);
    loadPrefs(); checkAuth().then((ok) => ok && refreshMe());
  }, [loadPrefs, checkAuth, refreshMe, refreshChats]);

  // ---------- wiring (once) ----------
  const handlers = useRef({});
  handlers.current = { newContext, onEvent, resume };
  useEffect(() => {
    if (!wired) {
      wired = true;
      L.on('ctx', (p) => handlers.current.newContext({ text: p.text || '', source: p.source, confidence: p.confidence || 0,
        preview: p.preview || null, shotId: p.shotId || null, copyFailed: !!p.copyFailed, manual: !!p.manual }));
      L.on('shot:busy', (p) => { const next = { ...EMPTY, source: 'screen', preview: p.preview }; ctxRef.current = next; setCtx(next); });
      L.on('act:event', (ev) => handlers.current.onEvent(ev));
      L.on('chat:resume', (c) => handlers.current.resume(c));
    }
    const onKey = (e) => { if (e.key === 'Escape') L.hide(); };
    const onScheme = (e) => setSystemDark(e.matches);
    document.addEventListener('keydown', onKey); darkQuery.addEventListener('change', onScheme);
    loadPrefs(); checkAuth().then((ok) => ok && refreshMe()); refreshChats();
    return () => { document.removeEventListener('keydown', onKey); darkQuery.removeEventListener('change', onScheme); };
  }, [loadPrefs, checkAuth, refreshMe, refreshChats]);

  // Window sizing. No conversation: the window follows the card's height. Conversation: the window takes a fixed
  // chat size once and the thread scrolls inside it (see [data-mode] in card.css and the `resize` handler in main.js).
  const chatMode = thread.length > 0;
  useEffect(() => {
    document.documentElement.dataset.mode = chatMode ? 'chat' : 'compact';
    if (chatMode) { L.resize({ mode: 'chat' }); return undefined; }
    let raf = 0;
    const measure = () => { cancelAnimationFrame(raf); raf = requestAnimationFrame(() => L.resize({ mode: 'compact', h: Math.ceil(document.body.getBoundingClientRect().height) })); };
    const ro = new ResizeObserver(measure);
    ro.observe(document.body); measure();
    return () => { cancelAnimationFrame(raf); ro.disconnect(); };
  }, [chatMode]);

  return {
    ctx, thread, busy, loggedIn, customs, prefs, name, remaining, tier, dev, debug, notice, pinned, copiedKey, focusTick,
    selections: sels.list, activeSel: sels.active, selPanelOpen, toggleSelPanel: () => setSelPanelOpen((v) => !v), activateSelection,
    savedChats, chatPanelOpen, chatQuery, setChatQuery, newConversation, openChatPanel, renameConversation, deleteConversation, resumeConversation,
    actionsOpen: actionsOpen && !busy, moreOpen, effectiveDark,
    toggleActions: () => { if (busyRef.current) return; if (actionsOpen) setEditing(false); setActionsOpen(!actionsOpen); }, // this card only; the lasting choice lives in Settings
    editing, toggleEditing: () => { setEditing((v) => !v); setMoreOpen(true); }, hideAction, restoreActions, removeCustom,
    toggleMore: () => setMoreOpen((v) => !v),
    run, ask, openLegal, showLocal, saveDoc, stop, regenerate, copy, replace, undo, toggleTheme, cycleSize, setLang, togglePin,
    close: () => L.hide(), openPanel: (tab) => L.openPanel(tab),
  };
}
