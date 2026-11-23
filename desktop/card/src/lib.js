// Action lists and small helpers. Ids match what the FastAPI backend already expects.
export const PRIMARY = [['explain', 'Explain'], ['summarize', 'Summarize'], ['simplify', 'Simplify'], ['define', 'Define'], ['translate', 'Translate']];
export const WRITE = [['rewrite', 'Rewrite'], ['fix_grammar', 'Fix grammar'], ['formal', 'Make formal'], ['shorten', 'Shorten']];
export const WORK = [['check_fine_print', 'Check fine print'], ['reply_options', 'Reply options'], ['extract_data', 'Extract data'], ['debug_code', 'Debug code']];
export const SCREEN = [['copy_table', 'Copy as table'], ['explain_chart', 'Explain chart'], ['mpesa_extract', 'M-Pesa receipt']];
export const SCREEN_MORE = [['copy_csv', 'Copy as CSV']];
export const REPLACE = new Set(['rewrite', 'fix_grammar', 'formal', 'shorten']);
export const LANGS = ['English', 'Kiswahili', 'French', 'Spanish', 'German', 'Arabic', 'Hindi', 'Chinese'];

export const LABEL = Object.fromEntries([...PRIMARY, ...WRITE, ...WORK, ...SCREEN, ...SCREEN_MORE]);

export const REMAIN_LABEL = {
  text_day: 'text actions left today',
  shots_day: 'screenshots left today',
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
  return md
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
  if (ctx.source === 'screen' && ctx.confidence && (ctx.confidence < 70 || ctx.text.length < 15)) {
    return 'The text is hard to read. Use a visual action, or capture a larger, clearer area.';
  }
  if (!ctx.copyFailed) return '';
  return ctx.manual
    ? 'Lysten cannot copy for you on this system. Copy your text first (Ctrl+C), then press the shortcut. Or press Ctrl+Shift+S and drag over the text.'
    : "Couldn't copy anything. If the page blocks selecting, try Reader Mode (Edge or Firefox: F9; Chrome: More tools, then Reading mode), or press Ctrl+Shift+S and drag over the text.";
}
