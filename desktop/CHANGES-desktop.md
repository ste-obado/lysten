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
- Quiz and exam use (several question screenshots, working on one): words every question contains (correct, answer, option, question,
  true, false...) no longer decide which highlight is meant, so "which one is correct" cannot jump you to another question; a near-tie
  stays on the highlight you are working on; doubting, checking or re-reading it ("are you sure", "what are the options", "give the exact
  question", "it is wrong", a typo like "anser") keeps it attached. Earlier questions now go back to the model with their highlight.
- Screenshots and OCR (the main cause of wrong quiz answers): a screenshot whose OCR confidence is under 90% (card/src/lib.js, OCR_TRUST) is
  sent to the vision model WITH the image, and so is every follow-up about it, so missed words no longer change the question. main.js keeps the
  6 newest screenshots in memory (RAM only, never on disk) under their own ids, so any of them, not only the newest, can be asked about again.
  Visual analyses are limited per plan (Free 3 a week): when that allowance is used up and the image was chosen only because OCR was weak, the
  card answers from the OCR text instead and says so. Highlights and OCR text were already saved with each chat (last 12 per chat).
- Pasting the AI's wrong answer back ("it gave me this answer [E315 aed") no longer jumps to another highlight whose text has the same
  words: words that appear in the AI's last two answers do not count as naming a topic (card/src/context.js, `quoted`). Typing
  "question 6" / "exercise 2" now goes to the highlight that starts with that number, and stays there until you name another.
- One image analysis per screenshot (it used to be one per follow-up, which used up the whole allowance in one conversation). The image is sent
  when OCR is under 90%, or when you say an answer built from OCR text was wrong ("there is no choice like that", "it is wrong", "where did
  this come from"). The vision model also sends back what it read in the screenshot (hidden from the answer); that text replaces the OCR text
  for the rest of the chat, so later questions use plain text and cost nothing. Questions about the picture itself (colour, chart, a mark) still
  use the image. A screenshot with no readable text and no transcript has nothing else to send, so it keeps using the image. The question that
  used the image is labelled "Looked at the screenshot image".
- Tests: `npm test` in desktop/card (93).


## v16
- Quick actions now open by themselves after a highlight or a screenshot (card/src/useCard.js). Only an explicit "collapsed" in Settings keeps them shut;
  the fold button in the card is for that card only and no longer saves a lasting choice. Settings checkbox reworded to match. Tests: autoopen.test.jsx.
- lib/api.js: if the server closes the stream without finishing (restart, proxy cut) the card shows "The answer was interrupted" instead of "Thinking" forever.


## v17.1 (for backend v20.2)
- Plan window shows each plan like a pricing page when the server describes plans in words: name, price per day / week / month, a tagline, "Everything in Free, and:",
  a tick list, and the fine print. The Free plan is shown first as plain information. Buttons and quotes (Pay / Renew / Upgrade / Switch later) are unchanged.
- When the server hides the exact numbers, the usage meters are replaced by one line: "Today's allowance: Plenty left / Running low / Used up for today".
- Works with the old backend too (numbers and meters as before). Only `renderer/app.js` and `renderer/styles.css` changed; the card was not rebuilt.
  The card footer still shows only the plan name when numbers are hidden; the "used all your ..." message on a refusal is unchanged.
- Dev panel still shows counters (it only appears when the server's dev tools are on).

Turnstile bot check (with backend v21.2)
- lib/captcha.js opens `<apiUrl>/captcha` in a small hidden window and reads the result from the window title (no preload, no IPC for that page).
  The window only appears when Cloudflare needs a click. It refuses any address that is not https (or http on this computer).
- Sign-up, sign-in and "send a code" (confirm account, reset password) each get a fresh one-time token, sent as `gotrue_meta_security.captcha_token`.
- Off by default: set `"captcha": true` in config.json (see backend DEPLOY.md for the order of steps).
