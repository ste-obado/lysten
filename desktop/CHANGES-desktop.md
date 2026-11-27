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
