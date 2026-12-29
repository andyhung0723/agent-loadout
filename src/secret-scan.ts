import type { Resource } from './manifest.ts';
import { shellWords, type ReadOptions } from './shell-words.ts';
import { isPlainObject } from './values.ts';

/**
 * Finds secrets by what the value looks like, not only by the key it sits under: a token in a
 * positional arg, a header or a URL query is caught as well as `API_KEY = "…"`.
 *
 * - known: a recognisable token format (sk-…, ghp_…, ctx7sk-…, JWT, …) → converted
 * - named: the value of a secret-named env/header/flag/query key, or a URL password → converted
 * - suspected: too short, too wordy or merely random-looking → flagged, hidden in previews
 *
 * Findings are positions in the original text, never decoded copies: what is reported as replaced
 * has to be the very characters that would otherwise be printed.
 */
const KNOWN_TOKENS = [
  /\bsk-ant-[\w-]{20,}/g,
  /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/g,
  /\bctx7sk-[\w-]{10,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/g,
  /\bgithub_pat_\w{20,}/g,
  /\bglpat-[\w-]{20,}/g,
  /\bxox[abposr]-[\w-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[\w-]{35}/g,
  /\bfigd_[\w-]{20,}/g,
  /\bntn_\w{30,}/g,
  /\b[sr]k_live_\w{20,}/g,
  /\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}/g,
];

const SECRET_NAME =
  /^(?!no-).*(token|secret|passw(or)?d|api[-_]?key|apikey|auth(?!or(?!iz))|credential|private[-_]?key|\bpat\b)/i;
const PASSWORD_NAME = /passw(or)?d|secret/i;
const STRUCTURAL_KEYS = new Set(['kind', 'name', 'key', 'to', 'mode', 'events', 'source']);
const MIN_NAMED_LENGTH = 8;

const FALLBACK_OPERATOR = /(\w+):?[-=+?]/y;
/** Same-length stand-ins, so positions stay valid while no rule mistakes a reference for a value. */
const REFERENCED = '\u0000';
const FALLBACK_SYNTAX = '\u0001';
const COVERED = /[\u0000\u0001]/;

/** A value that is only a variable or a command's output. */
const VARIABLE = /^(\$\w+|\$\(.*\)|`.*`)$/s;
const PLAIN_WORDS = /^[a-z]+([-_][a-z]+)*$/;
/** Words that name a setting before they are anybody's password. */
const SETTING_NAMES = /^(password|passwd|credential|secret|token)s?$/;

/** A whole string that is one `--flag=value`, `Header-Name: value` or `--header=Name: value`. */
const WHOLE_FLAG = /^--?([\w-]+)=(.*)$/ds;
const WHOLE_HEADER = /^(?:--?[\w-]+=)?([A-Za-z][\w-]*):\s*(.+)$/ds;
const LONE_FLAG = /^--?([\w-]+)$/;
const QUOTED_HEADER = /(\\?["'])([A-Za-z][\w-]*):\s*/g;
/** What comes before a value anywhere in a longer string: `NAME=`, `name:`, `"name":`, `--flag `. */
const ASSIGNMENT = /(?<![\w-])([\w-]+)(?:\\*["'])?(=|\s*:\s*)(?:(?:Bearer|Basic|Token)\s+)?/gi;
const FLAG_BEFORE_VALUE = /(?<![^\s"'(=])--?([\w-]+)(?:\s|\\\n)+(?!-)/g;
const INLINE_AUTH = /\b(?:Bearer|Basic)\s+([A-Za-z0-9._~+/=-]{16,})/dg;
const URL_IN_TEXT = /(?<![a-z0-9+.-])[a-z0-9+.-]+:\/\/(?:[^\s"'`<>\\]|\\(?!["'`]))+/gi;
/** A quote belongs to the password unless it is followed by what comes after a string. */
const URL_PASSWORD =
  /(?<![a-z0-9+.-])[a-z0-9+.-]+:\/\/[^\s/?#:@"'`<>]*:((?:[^\s/?#"'`]|["'`](?![,:;)\]}]))*)@/dgi;
const URL_PARAMETER = /[?&#]([^=&#]+)=([^&#]*)/dg;

export interface Finding {
  /** Exactly as written in the text, e.g. still percent-encoded. */
  value: string;
  start: number;
  end: number;
  /** Where it was found, used to name the reference (e.g. "API_KEY", "api-key", "token"). */
  hint?: string;
  confidence: 'known' | 'named' | 'suspected';
}

export interface Context {
  key?: string;
  previous?: string;
}

/** Where a value sits decides what can explain it away: a path or a word is no URL password. */
type Place = 'unread' | 'whole' | 'inline' | 'prose' | 'url-parameter' | 'url-password';

type Span = [start: number, end: number];

interface NamedValue {
  span: Span;
  name: string;
  place: Place;
}

/** `known`: values already identified nearby, reported wherever they show up again. */
export function findSecretsIn(
  text: string,
  context: Context = {},
  known: ReadonlySet<string> = new Set(),
): Finding[] {
  const { readable, fallbacks } = coverReferences(text);
  const certain: Finding[] = repeatsOf(known, text).filter(
    ({ start, end }) => !COVERED.test(readable.slice(start, end)),
  );
  const doubtful: Finding[] = [];

  for (const pattern of KNOWN_TOKENS) {
    for (const match of readable.matchAll(pattern)) {
      const span: Span = [match.index, match.index + match[0].length];
      certain.push(findingAt(text, span, 'known', hintFrom(context)));
    }
  }
  for (const { span, name, place } of [...fallbacks, ...namedValues(readable, context)]) {
    const mixed = readable.slice(...span).includes(REFERENCED);
    for (const part of literalParts(readable, span)) {
      const confidence = judge(text.slice(...part), name, place, mixed);
      if (!confidence) continue;
      const list = confidence === 'suspected' ? doubtful : certain;
      list.push(findingAt(text, part, confidence, name));
    }
  }

  const confident = merge(certain.map((finding) => withDollarSigns(text, finding)));
  const doubts = merge(doubtful.flatMap((finding) => without(text, finding, confident)));
  const explained = [...confident, ...doubts];
  return [...explained, ...randomLooking(text, readable, explained)].sort(
    (a, b) => a.start - b.start,
  );
}

function repeatsOf(known: ReadonlySet<string>, text: string): Finding[] {
  const found: Finding[] = [];
  for (const value of known) {
    if (value.length < MIN_NAMED_LENGTH || (PLAIN_WORDS.test(value) && value.length < 16)) {
      found.push(...repeatsOfWord(value, text));
      continue;
    }
    for (let at = text.indexOf(value); at >= 0; at = text.indexOf(value, at + value.length)) {
      found.push(findingAt(text, [at, at + value.length], 'named'));
    }
  }
  return found;
}

/**
 * A password can be a plain word, like the default of a database. It is replaced wherever it stands
 * on its own, but not inside a longer word (`postgres` in `postgresql`), as the name of a setting,
 * or as the scheme of a URL.
 */
function repeatsOfWord(word: string, text: string): Finding[] {
  const before = SETTING_NAMES.test(word) ? `|(?<![^\\s"'])--?` : '';
  const after = SETTING_NAMES.test(word) ? `|\\\\?["']?\\s*[=:]` : '';
  const literal = word.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&');
  const pattern = `(?<![A-Za-z0-9]${before})${literal}(?![A-Za-z0-9]|://${after})`;
  return [...text.matchAll(new RegExp(pattern, 'g'))].map(({ index }) =>
    findingAt(text, [index, index + word.length], 'named'),
  );
}

/** `$` right before a reference would turn it into an escaped one, so it goes along. */
function withDollarSigns(text: string, finding: Finding): Finding {
  let start = finding.start;
  while (text[start - 1] === '$') start--;
  return { ...finding, start, value: text.slice(start, finding.end) };
}

/** What is left of a doubtful value once the parts that are certain are taken out. */
function without(text: string, doubt: Finding, certain: Finding[]): Finding[] {
  let from = doubt.start;
  const rest: Finding[] = [];
  const keep = (to: number) => {
    const isWorthKeeping = /[a-z0-9]/i.test(text.slice(from, Math.max(from, to)));
    if (isWorthKeeping) rest.push({ ...findingAt(text, [from, to], 'suspected', doubt.hint) });
  };
  for (const { start, end } of certain) {
    if (end <= from || start >= doubt.end) continue;
    keep(start);
    from = end;
  }
  keep(doubt.end);
  return rest;
}

function findingAt(
  text: string,
  [start, end]: Span,
  confidence: Finding['confidence'],
  hint?: string,
): Finding {
  return { value: text.slice(start, end), start, end, confidence, ...(hint ? { hint } : {}) };
}

function coverReferences(text: string): { readable: string; fallbacks: NamedValue[] } {
  const covered = text.split('');
  const fallbacks: NamedValue[] = [];
  const open: { start: number; name?: string; fallback?: number }[] = [];
  for (let at = 0; at < text.length; at++) {
    if (text[at] === '$' && text[at + 1] === '{') {
      FALLBACK_OPERATOR.lastIndex = at + 2;
      const operator = FALLBACK_OPERATOR.exec(text);
      open.push({
        start: text[at - 1] === '$' ? at - 1 : at,
        ...(operator ? { name: operator[1]!, fallback: at + 2 + operator[0].length } : {}),
      });
    } else if (text[at] === '}' && open.length > 0) {
      const { start, name, fallback } = open.pop()!;
      if (fallback === undefined) {
        covered.fill(REFERENCED, start, at + 1);
        continue;
      }
      covered.fill(FALLBACK_SYNTAX, start, fallback);
      covered[at] = FALLBACK_SYNTAX;
      if (SECRET_NAME.test(name!)) {
        fallbacks.push({ span: [fallback, at], name: name!, place: 'whole' });
      }
    }
  }
  return { readable: covered.join(''), fallbacks };
}

function* namedValues(text: string, { key, previous }: Context): Generator<NamedValue> {
  const previousFlag = previous ? LONE_FLAG.exec(previous)?.[1] : undefined;
  const owner = [key, previousFlag].find((name) => name && SECRET_NAME.test(name));
  if (owner)
    yield { span: withoutScheme(text, [0, text.length], owner), name: owner, place: 'whole' };

  for (const whole of [WHOLE_FLAG.exec(text), WHOLE_HEADER.exec(text)]) {
    if (whole) yield* namedMatch(text, whole, 1, 2);
  }
  yield* valuesAfter(QUOTED_HEADER, text, ([, quote, name]) => ({
    ...{ name: name!, place: 'whole', read: { inside: quote! } },
  }));
  yield* valuesAfter(ASSIGNMENT, text, ([, name, sign]) =>
    sign === '='
      ? { name: name!, place: 'inline' }
      : { name: name!, place: 'prose', read: { bare: true } },
  );
  yield* valuesAfter(FLAG_BEFORE_VALUE, text, ([, name]) => ({ name: name!, place: 'inline' }));
  for (const match of text.matchAll(INLINE_AUTH)) {
    yield { span: match.indices![1]!, name: 'authorization', place: 'inline' };
  }

  for (const match of text.matchAll(URL_PASSWORD)) {
    yield { span: match.indices![1]!, name: 'password', place: 'url-password' };
  }
  for (const url of text.matchAll(URL_IN_TEXT)) {
    const inText = ([start, end]: Span): Span => [url.index + start, url.index + end];
    for (const parameter of url[0].matchAll(URL_PARAMETER)) {
      const name = decoded(parameter[1]!);
      if (!SECRET_NAME.test(name) && name !== 'key') continue;
      yield { span: inText(parameter.indices![2]!), name, place: 'url-parameter' };
    }
  }
}

function lineEndAfter(text: string, at: number): number {
  const lineEnd = text.indexOf('\n', at);
  return lineEnd < 0 ? text.length : lineEnd;
}

function* valuesAfter(
  pattern: RegExp,
  text: string,
  describe: (match: RegExpExecArray) => { name: string; place: Place; read?: ReadOptions },
): Generator<NamedValue> {
  const next = new RegExp(pattern);
  const readWord = shellWords(text);
  for (let match = next.exec(text); match; match = next.exec(text)) {
    const { place, read, ...found } = describe(match);
    const name = found.name.replace(/^-+/, '');
    if (!SECRET_NAME.test(name)) continue;
    const { start, end, quoted, isCut, isGuess } = readWord(next.lastIndex, read);
    if (isCut) yield { span: [end, lineEndAfter(text, end)], name, place: 'unread' };
    if (end === start) continue;
    yield {
      ...{ span: withoutScheme(text, [start, end], name), name },
      place: place === 'prose' && quoted ? 'inline' : place,
    };
    if (!isGuess) next.lastIndex = end;
  }
}

function decoded(name: string): string {
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

function* namedMatch(
  text: string,
  match: RegExpExecArray,
  nameGroup: number,
  valueGroup: number,
): Generator<NamedValue> {
  const name = match[nameGroup]!;
  if (!SECRET_NAME.test(name)) return;
  yield { span: withoutScheme(text, match.indices![valueGroup]!, name), name, place: 'whole' };
}

/** `Bearer x` → `x`; an Authorization header may use any scheme (`ApiKey x`). */
function withoutScheme(text: string, [start, end]: Span, name: string): Span {
  const scheme = /^(proxy-)?authorization$/i.test(name)
    ? /^[A-Za-z][\w-]*\s+(?=(?:\S+|\$\(.*\)|`.*`)$)/s
    : /^(?:Bearer|Basic|Token)\s+(?=(?:\S+|\$\(.*\)|`.*`)$)/is;
  return [start + (scheme.exec(text.slice(start, end))?.[0].length ?? 0), end];
}

/** What is written out in a value that may also hold references, without the quotes around it. */
function literalParts(text: string, [start, end]: Span): Span[] {
  return [...text.slice(start, end).matchAll(/[^\u0000\u0001]+/g)]
    .map((part) => withoutQuotes(text, [start + part.index, start + part.index + part[0].length]))
    .filter(([from, to]) => from < to);
}

function withoutQuotes(text: string, [start, end]: Span): Span {
  while (start < end && /^\\?["']/.test(text.slice(start, start + 2))) {
    start += text[start] === '\\' ? 2 : 1;
  }
  while (start < end && /["']/.test(text[end - 1]!)) {
    end -= text[end - 2] === '\\' ? 2 : 1;
  }
  return [start, Math.max(start, end)];
}

/** null: harmless. A secret-named key also holds paths, switches, numbers and variables. */
function judge(
  value: string,
  name: string,
  place: Place,
  mixed: boolean,
): 'named' | 'suspected' | null {
  const inShell = place === 'inline' || place === 'prose';
  if (place === 'unread') return 'suspected';
  if (VARIABLE.test(value)) return null;

  const isShort = value.length < MIN_NAMED_LENGTH;
  if (place === 'url-password') {
    return isShort ? (/[a-z0-9]/i.test(value) ? 'suspected' : null) : 'named';
  }
  if (/^(true|false)$/i.test(value)) return null;
  if (/^\d+$/.test(value) && !PASSWORD_NAME.test(name)) return null;

  if (place !== 'url-parameter') {
    if (value.includes('://') || value.startsWith('--') || isPath(value)) return null;
    if (/\s/.test(value)) {
      return place === 'prose' || (mixed && !/\d/.test(value)) ? null : 'suspected';
    }
    const isWord = /^[a-z]+([-_][a-z]+)*[.,!?]*$/i.test(value);
    if (isWord && inShell) return place === 'prose' ? null : 'suspected';
  }
  if (mixed && isShort) return /\d/.test(value) ? 'suspected' : null;
  return isShort ? 'suspected' : 'named';
}

/** Base64 can start with a slash too. */
function isPath(value: string): boolean {
  return /^[~./]/.test(value) && !highEntropy(value.slice(1));
}

/** Long high-entropy strings nothing else explains, including URL path segments. */
function* randomLooking(text: string, readable: string, explained: Finding[]): Generator<Finding> {
  const letters = readable.split('');
  for (const { start, end } of explained) letters.fill(' ', start, end);
  const rest = letters.join('');
  for (const word of rest.matchAll(/[^\s"'=&?,;:@#\u0000\u0001]+/g)) {
    const isUrlPath = word[0].startsWith('//');
    for (const piece of word[0].matchAll(isUrlPath ? /[^/]+/g : /.+/g)) {
      if (!highEntropy(piece[0])) continue;
      const start = word.index + piece.index;
      yield findingAt(text, [start, start + piece[0].length], 'suspected');
    }
  }
}

function highEntropy(value: string): boolean {
  if (value.length < 24 || !/^[A-Za-z0-9_+/=.-]+$/.test(value)) return false;
  if (/^[~./]/.test(value) || /^[\w.-]+\/[\w./-]+$/.test(value)) return false;
  const classes = [/[a-z]/, /[A-Z]/, /\d/].filter((pattern) => pattern.test(value)).length;
  if (classes < 3) return false;
  return shannon(value) >= 3.5;
}

function shannon(value: string): number {
  const counts = new Map<string, number>();
  for (const char of value) counts.set(char, (counts.get(char) ?? 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / value.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

function overlaps(a: Finding, b: Finding): boolean {
  return a.start < b.end && b.start < a.end;
}

/** Several rules can hit the same characters; the widest span wins so nothing is left behind. */
function merge(findings: Finding[]): Finding[] {
  const merged: Finding[] = [];
  for (const finding of findings.toSorted((a, b) => a.start - b.start || b.end - a.end)) {
    const last = merged.at(-1);
    if (!last || !overlaps(last, finding)) {
      merged.push({ ...finding });
      continue;
    }
    last.value += finding.value.slice(Math.max(0, last.end - finding.start));
    last.end = Math.max(last.end, finding.end);
    last.hint ??= finding.hint;
  }
  return merged;
}

function hintFrom({ key, previous }: Context): string | undefined {
  return key ?? (previous ? LONE_FLAG.exec(previous)?.[1] : undefined);
}

export interface ResourceSecret extends Finding {
  resource: string;
}

/** Every string a resource will write into a target config, with its key / previous sibling. */
export function scanResource(resource: Resource): ResourceSecret[] {
  const found: ResourceSecret[] = [];
  mapResourceStrings(resource, (text, context) => {
    for (const finding of findSecretsIn(text, context)) {
      found.push({ ...finding, resource: resource.name });
    }
    return text;
  });
  return found;
}

export function hasSuspectedSecret(resource: Resource): boolean {
  return scanResource(resource).some((finding) => finding.confidence === 'suspected');
}

/** For anything printed: a value that may be a secret shows only its length. */
export function hideSuspected(resource: Resource): Resource {
  const suspected = new Set(
    scanResource(resource)
      .filter((finding) => finding.confidence === 'suspected')
      .map(({ value }) => value),
  );
  return mapResourceStrings(resource, (text, context) =>
    replaceSpans(
      text,
      findSecretsIn(text, context, suspected),
      ({ value }) => `<hidden: ${value.length} characters>`,
    ),
  );
}

export function replaceSpans(
  text: string,
  findings: Finding[],
  replacement: (finding: Finding) => string,
): string {
  let from = 0;
  let result = '';
  for (const finding of findings) {
    result += text.slice(from, finding.start) + replacement(finding);
    from = finding.end;
  }
  return result + text.slice(from);
}

/** Rewrites every string a resource puts into a target config; other kinds pass through. */
export function mapResourceStrings(
  resource: Resource,
  map: (text: string, context: Context) => string,
): Resource {
  if (resource.kind !== 'mcp' && resource.kind !== 'hook' && resource.kind !== 'marketplace') {
    return resource;
  }
  return Object.fromEntries(
    Object.entries(resource).map(([key, item]) => [
      key,
      STRUCTURAL_KEYS.has(key) ? item : transform(item, { key }, map),
    ]),
  ) as unknown as Resource;
}

function transform(
  value: unknown,
  context: Context,
  map: (text: string, context: Context) => string,
): unknown {
  if (typeof value === 'string') return map(value, context);
  if (Array.isArray(value)) {
    return value.map((item, index) => {
      const previous = typeof value[index - 1] === 'string' ? value[index - 1] : undefined;
      return transform(item, { ...context, previous }, map);
    });
  }
  if (!isPlainObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, transform(item, { key }, map)]),
  );
}
