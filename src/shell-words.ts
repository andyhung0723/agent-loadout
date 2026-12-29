/**
 * Reads values out of command lines the way a shell would, as far as quotes go: `a'b'"c"` is one
 * value, and in `sh -c "KEY=x run"` the value ends where the outer quote does.
 */
const QUOTE = /'|\\{0,15}"/y;
/** The two ways to write a single quote inside single quotes. */
const REOPENED = /'\\''|'"'"'/y;
const COMMENT_START = /(?<![^\s;&|("'])#/y;
const WORD_END = /[\s;&|<>`]/;
/** What follows the quotes that end a value: more text, instead of a space or punctuation. */
const GOES_ON = /^[\\"']*[^\s;&|<>`,)\]}:\\"']/;
const LOOK_AHEAD = 20;
/** Quotes that were escaped more than once. Where such a value ends is not worth a guess. */
const DEEP_QUOTES = /[\\"']{6}/;
/** Joined to a closing quote these are the punctuation of JSON or prose, not more of the value. */
const JOINED_END = /[\s;&|<>`,)\]}]/;

export interface Word {
  start: number;
  end: number;
  /** Written in quotes, which `start` and `end` leave out. */
  quoted: boolean;
  /** The text goes on where the word seems to end, so its quotes were misread. */
  isCut?: boolean;
  /** Read as if no quote were open, because the open ones made no sense here. */
  isGuess?: boolean;
}

export interface ReadOptions {
  /** A quoted value ends with its quote, as in JSON, instead of joining what follows. */
  bare?: boolean;
  /** The value starts after this quote, as in `'Name: value'`, and goes on in what is joined to it. */
  inside?: string;
}

/** Call `readWord` with increasing positions; the text before them is read only once. */
export function shellWords(text: string): (start: number, options?: ReadOptions) => Word {
  const open: string[] = [];
  let at = 0;

  return (start, options = {}) => {
    while (at < start) at = step(text, at, open);
    if (text.startsWith("$'", start)) return { start, end: start, quoted: false, isCut: true };
    const word = readWord(text, start, [...open], options);
    if (DEEP_QUOTES.test(text.slice(start, word.end + LOOK_AHEAD))) return { ...word, isCut: true };
    if (word.end > word.start || word.quoted || open.length === 0) return word;
    // The quote here seems to close an earlier one. It opens a value if the quotes were misread.
    if (open.length === 1 && !GOES_ON.test(text.slice(start, start + LOOK_AHEAD))) return word;
    const value = readWord(text, start, [], options);
    const hasSpaces = /\s/.test(text.slice(value.start, value.end));
    return { ...value, isGuess: true, isCut: value.isCut || hasSpaces };
  };
}

function readWord(
  text: string,
  start: number,
  open: string[],
  { bare = false, inside }: ReadOptions,
): Word {
  if (inside && open.at(-1) !== inside) open.push(inside);
  const outside = open.length - (inside ? 1 : 0);
  const wordEnd = inside ? JOINED_END : WORD_END;
  const quote = inside ?? quoteAt(text, start, open);
  let closedAt: number | undefined;
  let isCut = false;
  let at = start;
  while (at < text.length) {
    const isBetweenQuotes = open.length === outside;
    if (isBetweenQuotes && (wordEnd.test(text[at]!) || (bare && closedAt !== undefined))) break;
    if (isBetweenQuotes || (inside?.endsWith('"') && open.length === outside + 1)) {
      const substitution = text.startsWith('$(', at) ? text.indexOf(')', at) : -1;
      if (substitution > 0) {
        at = substitution + 1;
        continue;
      }
    }
    const next = step(text, at, open);
    if (open.length < outside) {
      isCut = GOES_ON.test(text.slice(next, next + LOOK_AHEAD));
      break;
    }
    at = next;
    if (quote && open.length === outside) closedAt ??= at;
  }
  const end = Math.min(at, text.length);
  if (!quote || end === start) return { start, end, quoted: false, isCut: isCut && end > start };
  const opening = inside ? 0 : quote.length;
  if (closedAt === end)
    return { start: start + opening, end: end - quote.length, quoted: true, isCut };
  const neverCloses = closedAt === undefined;
  return { start: neverCloses ? start + opening : start, end, quoted: true, isCut };
}

/** Moves past one character, quote or comment, keeping track of which quotes are open. */
function step(text: string, at: number, open: string[]): number {
  if (isAt(COMMENT_START, text, at)) return endOfComment(text, at + 1, open);
  const quote = quoteAt(text, at, open);
  if (!quote) return at + escapedLength(text, at, open);
  const level = open.indexOf(quote);
  if (level < 0) open.push(quote);
  else open.length = level;
  return at + quote.length;
}

/** Quotes in a comment open nothing, but one that is already open can close there. */
function endOfComment(text: string, start: number, open: string[]): number {
  let at = start;
  while (at < text.length && text[at] !== '\n') {
    const quote = quoteAt(text, at, open);
    if (quote && open.includes(quote)) break;
    at += quote?.length ?? 1;
  }
  return at;
}

/** How far to go for one character: a single quote after a backslash is a letter like any other. */
function escapedLength(text: string, at: number, open: string[]): number {
  if (text[at] !== '\\' || isLiteral(open.slice(1))) return 1;
  if (open.length === 0) return 2;
  if (open[0] === "'") return open.length > 1 ? 2 : 1 + (reopenedAt(text, at + 1)?.length ?? 0);
  return /^\\{1,2}'/.exec(text.slice(at, at + 3))?.[0].length ?? 2;
}

/** Nothing is escaped in single quotes. */
function isLiteral(open: string[]): boolean {
  return open.at(-1)?.startsWith("'") ?? false;
}

function isAt(pattern: RegExp, text: string, at: number): boolean {
  pattern.lastIndex = at;
  return pattern.test(text);
}

function quoteAt(text: string, at: number, open: string[]): string | undefined {
  if (open.includes("'")) {
    const reopened = reopenedAt(text, at);
    if (reopened) return reopened;
  }
  QUOTE.lastIndex = at;
  const quote = QUOTE.exec(text)?.[0];
  const isEscapedBackslash = quote && quote.length % 2 === 1 && quote !== '"' && quote !== "'";
  return isEscapedBackslash ? undefined : quote;
}

function reopenedAt(text: string, at: number): string | undefined {
  REOPENED.lastIndex = at;
  return REOPENED.exec(text)?.[0];
}
