# Desktop changes (on top of lysten-desktop-update_1.zip, for backend-v4)

Card (card/src)
- Question bubbles are no longer cut after 3 lines.
- Code blocks have a Copy button; Markdown tables render as tables.
- Actions: "Your actions" first, built-in below. Edit mode: x removes (built-in = hidden, yours = deleted after a confirm); "Restore defaults".
- Selection memory (context.js): every highlight of a chat is kept (never overwritten), newest = active; "what did I highlight",
  "before this", "the first one", "compare both", "the previous error", "the database output" are understood; unrelated questions send
  no highlight and no old messages; answers about the highlights themselves are local (no server call, no limit used).
  Selections live per chat (saved with it, restored on resume), a "2/3" button on the chip opens the list.
- Asking for a PDF/Word sends doc:true so the server writes a full document.
- 46 tests: `npm test` in desktop/card.

Main process
- lib/doc.js: real tables, code, numbered lists, page numbers; file name from the document title.
- lib/store.js: chats keep selections, which highlights each exchange used, and local answers.
- main.js / preload.js: doc flag passed to the server; `quote` call for the plan window.

Plan window (backend-v4)
- Buttons say what will happen (Pay / Renew / Upgrade / Switch later) from GET /payments/quote; refused plans are greyed with the reason.
- Shows the plan running now and the scheduled one; payment history shows Started / Renewed / Upgraded / Scheduled / Refunded.

Consistency, beta tag and policy links
- Chat memory (card/src/context.js, backend app/actions.py): short follow-ups ("what of python", "i meant X", "programme in c#") keep the last
  exchanges; an old highlight no longer re-attaches itself to unrelated messages; screenshots with no readable text are real highlights;
  a linked chat (after 8 exchanges) keeps the carried exchanges for its first messages; every message sends at least the last exchange.
- A "Beta" tag in the card header, the main window sidebar and the sign-in screen, plus a short beta note on the card's welcome screen.
- Privacy Policy and Terms links: card footer ("Policy"), the card's welcome note, the main window sidebar and the sign-in screen.
  They open on your website. Set `siteUrl` in config.json (for example "https://lysten.example.com"). https only (http for localhost).
  Empty = the links say "not set up yet". The page names are fixed in the app (lib/legal.js), so nothing else can be opened.
- Picking a highlight or screenshot yourself (the "2/3" list): the picked one answers "this", "it" and bare requests; unrelated and fragment
  messages still leave it out. The newest screenshot keeps its image when picked again. An older screenshot with no readable text cannot be
  read again (the app keeps only the newest image, and a new text highlight clears it), so the card says so instead of sending nothing.
- Tests: `npm test` in desktop/card (74).

