import { MATH_MARK, cleanMath } from './math.js';
// Action lists and small helpers. Ids match what the FastAPI backend already expects.
export const PRIMARY = [['explain', 'Explain'], ['summarize', 'Summarize'], ['simplify', 'Simplify'], ['define', 'Define'], ['translate', 'Translate']];
export const WRITE = [['rewrite', 'Rewrite'], ['fix_grammar', 'Fix grammar'], ['formal', 'Make formal'], ['shorten', 'Shorten']];
export const WORK = [['check_fine_print', 'Check fine print'], ['reply_options', 'Reply options'], ['extract_data', 'Extract data'], ['debug_code', 'Debug code']];
export const SCREEN = [['copy_table', 'Copy as table'], ['explain_chart', 'Explain chart'], ['mpesa_extract', 'M-Pesa receipt']];
export const SCREEN_MORE = [['copy_csv', 'Copy as CSV']];
// What a chip asks when it is pressed on a screenshot: the question goes to the model together with the image.
export const CHIP_ASK = { explain: 'Explain this', summarize: 'Summarize this', simplify: 'Explain this in simpler words', define: 'Define the key terms in this' };
export const BUSY_RETRY_MS = 5000; // how long to wait before asking again when the AI was too busy
export const REPLACE = new Set(['rewrite', 'fix_grammar', 'formal', 'shorten']);
export const LANGS = ['English', 'Kiswahili', 'French', 'Spanish', 'German', 'Arabic', 'Hindi', 'Chinese'];

export const LABEL = Object.fromEntries([...PRIMARY, ...WRITE, ...WORK, ...SCREEN, ...SCREEN_MORE]);

// ---- how a typed message is sent
export const PASTE_LIMIT = 400; // longer than this is pasted material, not a question (the server allows 500 for a question)
export const TEXT_MAX = 6000; // the most text the server will work on
const PASTE_PROMPT = 'The message below was pasted by the user. If it contains a request or questions, do that. Otherwise explain it.';
export const VISUAL_WORDS = /\b(chart|graph|diagram|image|picture|photo|figure|table|screenshot|handwrit\w*|colou?r|circle[ds]?|arrow|drawn|drawing|shown|map)\b/i;
const clipLabel = (s) => { const t = oneLine(s); return t.length > 120 ? `${t.slice(0, 117)}...` : t; };

// OCR is free but can misread: low confidence, or hardly any text found.
// A screenshot whose OCR confidence is under 90% goes to the vision model with the image: OCR that misses words makes the AI answer
// the wrong question. (Visual analyses are limited per plan, so the card falls back to the OCR text when that allowance is used up.)
export const OCR_TRUST = 90;
// OCR text that is plainly broken or cut off, whatever its confidence (confidence only describes the text it did read).
//  1. Symbol noise: "M,;&" and "M,;" are subscripts and symbols the OCR choked on.
//  2. "...as follows:" with no table or list after it: the table was never read.
//  3. A multiple-choice question whose options were never read: the stem, then nothing (or a stray "x" / "| X").
// Open-ended questions and pages with several questions are not flagged by 3: only a single exam-style stem with no options is.
// Anything these miss is caught by the text model itself, which answers NEED_IMAGE when the text is unusable (see useCard.js).
const substantive = (l) => (l.match(/[A-Za-z0-9]/g) || []).length >= 3;
export function ocrLooksIncomplete(text) {
  const t = (text || '').trim();
  if (!t) return false;
  const plain = t.replace(/&#?\w+;/g, ' '); // &lt; and &amp; are real text in an HTML question, not noise
  if ((plain.match(/[A-Za-z][,;:&]{2,}/g) || []).length >= 2) return true;
  const lines = t.split('\n');
  const intro = lines.map((l) => /follow(s|ing)?\s*:\s*$/i.test(l.trim())).lastIndexOf(true);
  if (intro >= 0 && lines.slice(intro + 1).filter(substantive).length < 2) return true;
  if (t.length > 400 || !t.includes('?')) return false;
  const headers = (t.match(/\bquestion\s*\d+/gi) || []).length;
  if (headers > 1) return false;
  if (headers === 0 && !/\b(which|select|choose|correct(ly)?|following)\b/i.test(t)) return false;
  if ((t.match(/(?:^|\s)\(?[A-Ha-h][.)]\s+\S/g) || []).length >= 2) return false; // "A. ... B. ..." options on any layout
  const tail = t.slice(t.lastIndexOf('?') + 1);
  return tail.split('\n').filter(substantive).length < 2; // fewer than 2 real lines after the stem: the options are missing
}
export const ocrIsWeak = (c) => c.confidence < OCR_TRUST || c.text.trim().length < 15 || ocrLooksIncomplete(c.text);

// Typed message plus what is on the card -> what to send.
//   pasted:  long text typed or pasted into the box. It becomes the text to work on (nothing else is mixed in).
//   visual:  a screenshot question goes to the vision model with the image when OCR is weak or the question is about
//            the picture itself (chart, table, colours...). Otherwise the free OCR text is enough.
export function planChat(c, q) {
  const question = q.trim();
  if (question.length > PASTE_LIMIT) {
    return { pasted: true, visual: false, text: question.slice(0, TEXT_MAX), instruction: PASTE_PROMPT,
      label: clipLabel(question), cut: question.length > TEXT_MAX };
  }
  const visual = c.source === 'screen' && (ocrIsWeak(c) || VISUAL_WORDS.test(question));
  return { pasted: false, visual, text: c.text, instruction: question, label: question, cut: false };
}

// "give me a pdf" / "save it as a Word document": the model writes the content and the app saves the file.
// Questions ("what is a PDF?", "how do I make a PDF?") are not file requests.
const QUESTION_START = /^\s*(how|what|why|which|where|when|who)\b/i;
const FILE_VERB = /\b(give|get|make|create|save|export|turn|put|convert|produce|generate|download|send|write|prepare)\b/i;
const FILE_PREP = /\b(as|in|into|to)\s+(a\s+|an\s+)?(pdf|docx?|word)\b/i;
export function fileRequest(q = '') {
  if (QUESTION_START.test(q)) return null;
  const pdf = /\bpdf\b/i.test(q);
  const docx = /\b(docx?|(ms|microsoft)\s*word|word\s+(doc|docs|document|file))\b/i.test(q);
  if (!pdf && !docx) return null;
  if (!FILE_VERB.test(q) && !FILE_PREP.test(q)) return null;
  return pdf ? 'pdf' : 'docx';
}

export const REMAIN_LABEL = {
  text_day: 'text actions left today',
  visual_day: 'visual analyses left today',
  visual_week: 'visual analyses left this week',
};

// A chat holds up to CHAT_CAP exchanges. A new highlight continues the chat if the last answer was
// under IDLE_MS ago; a full chat is followed by a new one linked to it.
export const CHAT_CAP = 8;
export const IDLE_MS = 10 * 60 * 1000;
export const SIZES = ['sm', 'md', 'lg'];
export const SIZE_NAME = { sm: 'Small', md: 'Medium', lg: 'Large' };

// One line for the chip: collapse line breaks and runs of spaces.
export const oneLine = (s = '') => s.replace(/\s+/g, ' ').trim();

// Models sometimes answer in Markdown. The card shows, copies and pastes plain text.
// Emphasis is only stripped at word edges, so snake_case_names and 2*3*4 survive.
export function toPlain(md = '') {
  return cleanMath(md)
    .replace(new RegExp(MATH_MARK, 'g'), '  ')
    .replace(/```[a-z0-9_-]*\n?([\s\S]*?)(```|$)/gi, '$1')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s{0,3}>\s?/gm, '')
    .replace(/(^|[\s(])(\*\*|__)(?=\S)([^\n]+?)\2(?=[\s).,;:!?]|$)/g, '$1$3')
    .replace(/(^|[\s(])(\*|_)(?=\S)([^*_\n]+?)\2(?=[\s).,;:!?]|$)/g, '$1$3')
    .replace(/\[([^\]\n]+)\]\((https?:[^)\s]+)\)/g, '$1 ($2)')
    .replace(/^(\s*)[*+]\s+/gm, '$1- ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function contextTip(ctx) {
  if (ctx.source === 'screen' && ctx.confidence && ocrIsWeak(ctx)) {
    return 'The text on screen is hard to read, so Lysten will use the screenshot itself when you ask.';
  }
  if (!ctx.copyFailed) return '';
  return ctx.manual
    ? 'Lysten cannot copy for you on this system. Copy your text first (Ctrl+C), then press the shortcut. Or press Ctrl+Shift+S and drag over the text.'
    : "Couldn't copy anything. If the page blocks selecting, try Reader Mode (Edge or Firefox: F9; Chrome: More tools, then Reading mode), or press Ctrl+Shift+S and drag over the text.";
}
