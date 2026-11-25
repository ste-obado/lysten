import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useCard } from './useCard.js';
import { LANGS, PRIMARY, REMAIN_LABEL, SCREEN, SCREEN_MORE, SIZE_NAME, WORK, WRITE, contextTip, oneLine, toPlain } from './lib.js';

// ---------- icons (16px grid, drawn with currentColor so both themes work) ----------
const Svg = ({ children, fill }) => <svg viewBox="0 0 16 16" aria-hidden="true" className={fill ? 'fill' : ''}>{children}</svg>;
const PinIcon = () => <Svg><path d="M6 2h4l-.6 4.2L11.5 9h-7l2.1-2.8zM8 9v5" strokeLinejoin="round" /></Svg>;
const CloseIcon = () => <Svg><path d="M3.5 3.5l9 9M12.5 3.5l-9 9" strokeLinecap="round" /></Svg>;
const ChevronIcon = () => <Svg><path d="M6 3.5L10.5 8 6 12.5" strokeLinecap="round" strokeLinejoin="round" /></Svg>;
const SendIcon = () => <Svg><path d="M8 13V3.5M3.8 7.5L8 3.3l4.2 4.2" strokeLinecap="round" strokeLinejoin="round" /></Svg>;
const StopIcon = () => <Svg fill><rect x="4" y="4" width="8" height="8" rx="1" /></Svg>;
const SunIcon = () => <Svg><circle cx="8" cy="8" r="2.8" /><path d="M8 1.5v1.6M8 12.9v1.6M1.5 8h1.6M12.9 8h1.6M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M3.4 12.6l1.1-1.1M11.5 4.5l1.1-1.1" strokeLinecap="round" /></Svg>;
const MoonIcon = () => <Svg><path d="M13 9.6A5.4 5.4 0 0 1 6.4 3a5.4 5.4 0 1 0 6.6 6.6z" strokeLinejoin="round" /></Svg>;
const DownIcon = () => <Svg><path d="M8 3v9.5M3.8 8.5L8 12.7l4.2-4.2" strokeLinecap="round" strokeLinejoin="round" /></Svg>;
const DotsIcon = () => <Svg><path d="M3 8h.01M8 8h.01M13 8h.01" strokeLinecap="round" strokeWidth="2.6" /></Svg>;

// A small, dependency-free Markdown renderer for model replies. It renders text as
// React nodes (never injects HTML), and only makes http(s) links clickable.
function InlineMarkdown({ text }) {
  const parts = [];
  const pattern = /(\*\*[^*]+\*\*|`[^`]+`|\*[^*]+\*|https?:\/\/[^\s<>]+)/g;
  let last = 0; let match; let index = 0;
  while ((match = pattern.exec(text))) {
    if (match.index > last) parts.push(text.slice(last, match.index));
    const token = match[0];
    if (token.startsWith('**')) parts.push(<strong key={index++}>{token.slice(2, -2)}</strong>);
    else if (token.startsWith('`')) parts.push(<code key={index++}>{token.slice(1, -1)}</code>);
    else if (token.startsWith('*')) parts.push(<em key={index++}>{token.slice(1, -1)}</em>);
    else {
      const href = token.replace(/[),.!?]+$/, '');
      const tail = token.slice(href.length);
      parts.push(<a key={index++} href={href} onClick={(e) => { e.preventDefault(); window.lysten.openExternal?.(href); }}>{href}</a>);
      if (tail) parts.push(tail);
    }
    last = pattern.lastIndex;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

function MarkdownAnswer({ text }) {
  const lines = String(text || '').replace(/\r/g, '').split('\n');
  const blocks = []; let paragraph = []; let list = []; let code = []; let inCode = false; let codeLang = '';
  const flushParagraph = () => { if (paragraph.length) { blocks.push(<p key={`p${blocks.length}`}><InlineMarkdown text={paragraph.join(' ')} /></p>); paragraph = []; } };
  const flushList = () => { if (list.length) { const ordered = list[0].ordered; const Tag = ordered ? 'ol' : 'ul'; blocks.push(<Tag key={`l${blocks.length}`}>{list.map((item, i) => <li key={i}><InlineMarkdown text={item.text} /></li>)}</Tag>); list = []; } };
  lines.forEach((line) => {
    const fence = line.match(/^\s*```\s*([\w+-]*)/);
    if (fence) { flushParagraph(); flushList(); if (inCode) { blocks.push(<pre className="code-block" key={`c${blocks.length}`}><code>{code.join('\n')}</code></pre>); code = []; inCode = false; codeLang = ''; } else { inCode = true; codeLang = fence[1]; } return; }
    if (inCode) { code.push(line); return; }
    if (!line.trim()) { flushParagraph(); flushList(); return; }
    const heading = line.match(/^\s{0,3}(#{1,3})\s+(.+)$/);
    if (heading) { flushParagraph(); flushList(); const Tag = `h${heading[1].length}`; blocks.push(<Tag key={`h${blocks.length}`}><InlineMarkdown text={heading[2]} /></Tag>); return; }
    const item = line.match(/^\s*(?:([-*+])|(\d+)[.)])\s+(.+)$/);
    if (item) { flushParagraph(); const ordered = !!item[2]; if (list.length && list[0].ordered !== ordered) flushList(); list.push({ ordered, text: item[3] }); return; }
    if (/^\s*>/.test(line)) { flushParagraph(); flushList(); blocks.push(<blockquote key={`q${blocks.length}`}><InlineMarkdown text={line.replace(/^\s*>\s?/, '')} /></blockquote>); return; }
    if (/^\s*---+\s*$/.test(line)) { flushParagraph(); flushList(); blocks.push(<hr key={`r${blocks.length}`} />); return; }
    flushList(); paragraph.push(line.trim());
  });
  flushParagraph(); flushList();
  if (inCode && code.length) blocks.push(<pre className="code-block" key={`c${blocks.length}`}><code>{code.join('\n')}</code></pre>);
  return <div className="markdown">{blocks}</div>;
}

// ---------- pieces ----------
function Header({ pinned, onPin, onClose, onCapture }) {
  return (
    <header className="bar">
      <div className="brand">
        <img className="mark" src="../../assets/mark.png" alt="" />
        <span className="word">Lysten</span>
      </div>
      <div className="tools">
        <button className="capture-screen" onClick={onCapture} title="Capture part of your screen">▧ <span>Screenshot</span></button>
        <button className="icon" aria-pressed={pinned} onClick={onPin} title="Keep this window open" aria-label="Keep window open"><PinIcon /></button>
        <button className="icon" onClick={onClose} title="Close (Esc)" aria-label="Close"><CloseIcon /></button>
      </div>
    </header>
  );
}

function ConversationManager({ s }) {
  const filtered = s.savedChats.filter((c) => {
    const q = s.chatQuery.trim().toLowerCase();
    return !q || `${c.title || ''} ${c.source || ''}`.toLowerCase().includes(q);
  });
  const recent = filtered.slice(0, 12);
  const dateLabel = (ts) => {
    const d = new Date(ts || Date.now());
    const today = new Date();
    return d.toDateString() === today.toDateString()
      ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      : d.toLocaleDateString([], { month: 'short', day: 'numeric' });
  };
  return (
    <section className="conversation-manager">
      <div className="conversation-actions">
        <button className="conversation-new" onClick={s.newConversation} disabled={s.busy}>＋ <span>New chat</span></button>
        <button className={`conversation-toggle${s.chatPanelOpen ? ' active' : ''}`} onClick={s.openChatPanel} aria-expanded={s.chatPanelOpen}>
          <span>Recent chats</span><span className="chat-count">{s.savedChats.length}</span>
        </button>
      </div>
      {s.chatPanelOpen && (
        <div className="conversation-panel">
          <div className="conversation-search">
            <span aria-hidden="true">⌕</span>
            <input value={s.chatQuery} onChange={(e) => s.setChatQuery(e.target.value)} placeholder="Search conversations" aria-label="Search conversations" />
            {s.chatQuery && <button onClick={() => s.setChatQuery('')} aria-label="Clear search">×</button>}
          </div>
          <div className="conversation-list">
            {!recent.length ? <p className="conversation-empty">{s.chatQuery ? 'No conversations match your search.' : 'Your recent conversations will appear here.'}</p> : recent.map((c) => (
              <div className="conversation-item" key={c.id}>
                <button className="conversation-open" onClick={() => s.resumeConversation(c.id)} title={c.title || 'Open conversation'}>
                  <span className="conversation-title">{c.title || 'Conversation'}</span>
                  <span className="conversation-meta">{dateLabel(c.ts)} · {c.turns} {c.turns === 1 ? 'exchange' : 'exchanges'}</span>
                </button>
                <button className="conversation-more" onClick={() => s.renameConversation(c.id)} title="Rename conversation" aria-label={`Rename ${c.title || 'conversation'}`}>✎</button>
                <button className="conversation-more delete" onClick={() => s.deleteConversation(c.id)} title="Delete conversation" aria-label={`Delete ${c.title || 'conversation'}`}>×</button>
              </div>
            ))}
          </div>
          {filtered.length > 12 && <div className="conversation-foot">Showing the 12 most recent matches</div>}
        </div>
      )}
    </section>
  );
}

function ContextChip({ ctx }) {
  const isScreen = ctx.source === 'screen';
  const line = oneLine(ctx.text);
  let body;
  if (line) body = <span className="hl">{line}</span>;
  else if (isScreen) body = <span className="muted">{ctx.confidence ? 'No text found on screen' : 'Reading the screen...'}</span>;
  else body = <span className="muted">Nothing selected. Type a question below.</span>;
  return (
    <div className="ctx" title={ctx.text || undefined}>
      {ctx.preview && <img className="thumb" src={ctx.preview} alt="Screenshot" />}
      <span className="txt">{body}</span>
      {isScreen && ctx.confidence > 0 && <span className="conf">{ctx.confidence}%</span>}
    </div>
  );
}

function ActionsFold({ s }) {
  const { ctx, busy, actionsOpen, moreOpen, customs, prefs } = s;
  const hasText = !!ctx.text.trim();
  const isScreen = ctx.source === 'screen';
  const btn = (id, label, extra) => <button key={id} className="btn" disabled={busy} onClick={() => s.run(id, extra)}>{label}</button>;
  const group = (key, items) => <div className="group" key={key}>{items}</div>;

  const rows = [];
  if (hasText) rows.push(group('primary', PRIMARY.map(([id, label]) => btn(id, label))));
  if (hasText) rows.push(
    <div className="group" key="docs">
      <span className="glabel">Save as</span>
      <button className="btn" disabled={busy} onClick={() => s.saveDoc('docx', ctx.text)}>Word</button>
      <button className="btn" disabled={busy} onClick={() => s.saveDoc('pdf', ctx.text)}>PDF</button>
    </div>);
  if (hasText && ctx.source === 'selection') rows.push(group('write', WRITE.map(([id, label]) => btn(id, label))));
  if (isScreen) {
    rows.push(group('screen', [
      hasText && <button key="local" className="btn" onClick={s.showLocal}>Extract text (free)</button>,
      ...SCREEN.map(([id, label]) => btn(id, label, { visual: true })),
    ]));
  }
  const toggleMore = <button key="more" className="btn quiet" aria-expanded={moreOpen} onClick={s.toggleMore}>{moreOpen ? 'Less' : 'More'}</button>;

  return (
    <section className="actions">
      <button className="fold" aria-expanded={actionsOpen} aria-controls="actions-body" disabled={busy} onClick={s.toggleActions}>
        <ChevronIcon /><span>Actions</span>
      </button>
      {actionsOpen && (
        <div id="actions-body" className="actions-body">
          {rows}
          <div className="group">{toggleMore}</div>
          {moreOpen && (
            <>
              {hasText && group('work', WORK.map(([id, label]) => btn(id, label)))}
              {hasText && customs.length > 0 && group('custom', customs.map((c) => (
                <button key={c.id} className="btn" disabled={busy} onClick={() => s.run('custom', { instruction: c.prompt, name: c.name })}>{c.name}</button>)))}
              {hasText && (
                <label className="lang">Translate to
                  <select value={prefs.lang} onChange={(e) => s.setLang(e.target.value)}>{LANGS.map((n) => <option key={n}>{n}</option>)}</select>
                </label>
              )}
              {isScreen && group('screen-more', SCREEN_MORE.map(([id, label]) => btn(id, label, { visual: true })))}
            </>
          )}
        </div>
      )}
    </section>
  );
}

function Thread({ s }) {
  const { thread, busy, copiedKey } = s;
  const ref = useRef(null); const stick = useRef(true);
  const [away, setAway] = useState(false); // scrolled up from the newest text: show the jump button
  useLayoutEffect(() => { const el = ref.current; if (el && stick.current) el.scrollTop = el.scrollHeight; }, [thread]);
  if (!thread.length) return null;
  const lastAi = [...thread].reverse().find((m) => m.kind === 'ai');
  const onScroll = (e) => { const el = e.currentTarget; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24; setAway(!stick.current); };
  const toLatest = () => { const el = ref.current; if (el) { stick.current = true; el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' }); setAway(false); } };
  return (
    <div className="thread-wrap">
    <div className="thread" ref={ref} onScroll={onScroll} role="log" aria-busy={busy}>
      {thread.map((m) => {
        if (m.kind === 'user') return <div key={m.key} className="bubble">{m.text}</div>;
        if (m.kind === 'divider') {
          return (
            <div key={m.key} className="divider" role="separator">
              {m.link ? <button onClick={() => s.openPanel('history')} title="Open the previous chat in History">{m.text}</button> : <span>{m.text}</span>}
            </div>
          );
        }
        const settled = m.status !== 'streaming';
        return (
          <div key={m.key} className="reply">
            <div className={`answer${m.status === 'streaming' ? ' streaming' : ''}`}><MarkdownAnswer text={m.text} /></div>
            {m.status === 'stopped' && <span className="tag">Stopped</span>}
            {m === lastAi && settled && (
              <div className="tools-row">
                <button className="mini" onClick={() => s.copy(m)} aria-label="Copy as plain text">{copiedKey === m.key ? 'Copied' : 'Copy'}</button>
                {m.canRegen && <button className="mini" onClick={s.regenerate}>Regenerate</button>}
                <button className="mini" onClick={() => s.saveDoc('docx', m.text)} aria-label="Save answer as a Word document">Word</button>
                <button className="mini" onClick={() => s.saveDoc('pdf', m.text)} aria-label="Save answer as a PDF">PDF</button>
                {m.canReplace && m.status === 'done' && <button className="mini solid" onClick={() => s.replace(m)}>Replace selection</button>}
              </div>
            )}
          </div>
        );
      })}
    </div>
    {away && <button className="to-latest" onClick={toLatest} aria-label="Jump to latest" title="Jump to latest"><DownIcon /></button>}
    </div>
  );
}

function Notice({ notice }) {
  if (!notice) return null;
  return (
    <div className={`note${notice.kind === 'error' ? ' error' : ''}`} role="status">
      <span>{notice.text}</span>
      {notice.action && <button className="btn" onClick={notice.action.fn}>{notice.action.label}</button>}
    </div>
  );
}

function Composer({ s }) {
  const [q, setQ] = useState('');
  const input = useRef(null);
  useEffect(() => { input.current?.focus(); }, [s.focusTick, s.busy]);
  const send = () => { const v = q.trim(); if (!v || s.busy) return; setQ(''); s.ask(v); };
  useEffect(() => { // grow with the text (up to about 6 lines), shrink back after sending
    const el = input.current; if (!el) return;
    el.style.height = 'auto'; el.style.height = `${Math.min(el.scrollHeight, 110)}px`;
  }, [q]);
  const onKey = (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); } };
  const shot = s.ctx.source === 'screen';
  const placeholder = s.thread.length ? (shot ? 'Ask a follow-up about the screenshot' : 'Ask a follow-up')
    : shot ? 'Ask about the screenshot' : s.ctx.text ? 'Ask about this' : 'Ask anything';
  return (
    <div className="composer">
      <textarea ref={input} rows={1} value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={onKey}
        placeholder={placeholder} aria-label="Your question" autoComplete="off" spellCheck="true" />
      {s.busy
        ? <button className="send" onClick={s.stop} aria-label="Stop" title="Stop"><StopIcon /></button>
        : <button className="send" onClick={send} disabled={!q.trim()} aria-label="Send" title="Send (Enter)"><SendIcon /></button>}
    </div>
  );
}

function MetaBar({ s }) {
  const { remaining, tier, dev, prefs, effectiveDark } = s;
  const first = remaining && (remaining.text_day ? ['text_day', remaining.text_day] : Object.entries(remaining)[0]);
  const parts = [];
  if (dev) parts.push('DEV');
  if (tier) parts.push(tier.charAt(0).toUpperCase() + tier.slice(1));
  const counter = first ? `${first[1].left} ${REMAIN_LABEL[first[0]] || first[0]}` : '';
  const all = remaining ? Object.entries(remaining).map(([k, v]) => `${v.left} ${REMAIN_LABEL[k] || k}`).join('\n') : '';
  return (
    <footer className="meta">
      <button className={`remain${first && first[1].left <= 3 ? ' low' : ''}`} onClick={() => s.openPanel('plan')} title={all || 'Plans'}>
        {[parts.join(' '), counter].filter(Boolean).join(' · ') || 'Plans'}
      </button>
      <div className="meta-tools">
        <button className="icon" onClick={s.cycleSize} title={`Text size: ${SIZE_NAME[prefs.textSize]}`} aria-label={`Text size: ${SIZE_NAME[prefs.textSize]}. Change`}>
          <span className="aa" data-size={prefs.textSize}>Aa</span>
        </button>
        <button className="icon" onClick={s.toggleTheme} title={effectiveDark ? 'Switch to light mode' : 'Switch to dark mode'} aria-label={effectiveDark ? 'Switch to light mode' : 'Switch to dark mode'}>
          {effectiveDark ? <SunIcon /> : <MoonIcon />}
        </button>
        <button className="icon" onClick={() => s.openPanel('history')} title="History, plans and settings" aria-label="Open history, plans and settings"><DotsIcon /></button>
      </div>
    </footer>
  );
}

// ---------- the card ----------
export default function Card() {
  const s = useCard();
  const hasText = !!s.ctx.text.trim();
  const canAct = hasText || s.ctx.source === 'screen';
  const tip = contextTip(s.ctx);

  return (
    <div className="card" data-actions={s.actionsOpen ? 'open' : 'closed'} data-panel={s.chatPanelOpen ? 'open' : 'closed'}>
      <Header pinned={s.pinned} onPin={s.togglePin} onClose={s.close} onCapture={() => window.lysten.captureScreen?.()} />
      <ConversationManager s={s} />
      {!s.loggedIn ? (
        <div className="signin">
          <p>Sign in to use Lysten.</p>
          <button className="btn primary" onClick={() => s.openPanel('history')}>Sign in</button>
        </div>
      ) : (
        <>
          <ContextChip ctx={s.ctx} />
          {tip && <p className="note">{tip}</p>}
          {!s.thread.length && (
            <section className="welcome">
              <div className="welcome-title">{s.name ? `Hello ${s.name}, what's on today?` : "Hello, what's on today?"}</div>
              <div className="welcome-sub">Ask anything, or highlight text and press the shortcut.</div>
              <div className="suggestions">
                <button onClick={() => s.ask('Explain this in simple terms')}>Explain simply</button>
                <button onClick={() => s.ask('Summarize the key points')}>Summarize</button>
                <button onClick={() => s.ask('Give me an example')}>Give an example</button>
              </div>
            </section>
          )}
          <Thread s={s} />
          <Notice notice={s.notice} />
          {s.dev && s.debug && <p className="debug">{s.debug.cached ? 'dev: served from cache, no AI call'
            : `dev: ${s.debug.model}, ${s.debug.source}, first word ${s.debug.first_token_ms} ms, total ${s.debug.total_ms} ms`}</p>}
          {canAct && <ActionsFold s={s} />}
          <Composer s={s} />
        </>
      )}
      <MetaBar s={s} />
    </div>
  );
}
