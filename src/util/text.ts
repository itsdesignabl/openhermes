/**
 * Cutting long text down to a limit while keeping its start and its end. The end of a command's output,
 * or of any tool result, usually holds the error or the summary, so a cut that kept only the start would
 * lose the part that matters most. The line put in between tells the model that something is missing.
 */

/** Share of the limit given to the start; the rest goes to the end. */
export const HEAD_SHARE = 0.75;

const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;

/** True when a cut at `at` would split a character made of two UTF-16 units (an emoji, for one). */
function splitsPair(text: string, at: number): boolean {
  return at > 0 && at < text.length && isHigh(text.charCodeAt(at - 1)) && isLow(text.charCodeAt(at));
}

/** Where to end a kept start of at most `at` units: one earlier when `at` would split a character. */
export function cutBefore(text: string, at: number): number {
  const i = Math.max(0, Math.min(at, text.length));
  return splitsPair(text, i) ? i - 1 : i;
}

/** Where to begin a kept end of at most `text.length - at` units: one later when `at` would split a character. */
export function cutAfter(text: string, at: number): number {
  const i = Math.max(0, Math.min(at, text.length));
  return splitsPair(text, i) ? i + 1 : i;
}

/** How many characters (code points) text has between `from` and `to`, counting a two-unit character once. */
export function countChars(text: string, from = 0, to = text.length): number {
  let n = 0;
  for (let i = from; i < to; i++) if (!(isLow(text.charCodeAt(i)) && i > from && isHigh(text.charCodeAt(i - 1)))) n++;
  return n;
}

/** The line put where text was left out. */
export function leftOutLine(chars: number): string {
  return `\n[… ${chars} characters left out …]\n`;
}

/**
 * Text cut to at most `limit` units plus the line saying what was left out: the first three quarters of
 * the limit and the last quarter are kept. Text within the limit comes back as it is.
 */
export function keepEnds(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const head = cutBefore(text, Math.floor(limit * HEAD_SHARE));
  const tail = cutAfter(text, text.length - (limit - Math.floor(limit * HEAD_SHARE)));
  return text.slice(0, head) + leftOutLine(countChars(text, head, tail)) + text.slice(tail);
}
