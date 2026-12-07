/**
 * `--only` selectors: `<resource>[@<target>]`, where `<resource>` is `kind:name`, a bare name,
 * `kind:*` or `*`. Resource ids may themselves contain `@` (plugins: `plugin:name@marketplace`),
 * so a selector matches an item when either the whole selector matches its resource, or the part
 * before the last `@` matches its resource and the part after it names its target.
 * Several selectors are OR'ed.
 */
export class OnlyError extends Error {}

export function matchesOnly(
  item: { resource: string; target: string },
  selectors: readonly string[] | undefined,
): boolean {
  if (!selectors || selectors.length === 0) return true;
  return selectors.some((selector) => matches(item, selector));
}

/** Keep the items any selector matches; a selector that matches nothing is a usage error. */
export function filterOnly<T extends { resource: string; target: string }>(
  items: T[],
  selectors: readonly string[] | undefined,
): T[] {
  if (!selectors || selectors.length === 0) return items;
  const unmatched = selectors.filter((selector) => !items.some((item) => matches(item, selector)));
  if (unmatched.length > 0) {
    throw new OnlyError(`--only matches nothing: ${unmatched.join(', ')}`);
  }
  return items.filter((item) => matchesOnly(item, selectors));
}

function matches(item: { resource: string; target: string }, selector: string): boolean {
  const at = selector.lastIndexOf('@');
  const pattern = selector.slice(0, at);
  const wantedTarget = selector.slice(at + 1);
  if (selector === '' || (at !== -1 && (pattern === '' || wantedTarget === ''))) {
    throw new OnlyError(`invalid --only "${selector}" (expected <resource>[@<target>])`);
  }
  if (matchesResource(item.resource, selector)) return true;
  return at !== -1 && wantedTarget === item.target && matchesResource(item.resource, pattern);
}

function matchesResource(resource: string, pattern: string): boolean {
  if (pattern === '*' || pattern === resource) return true;
  const [kind, name] = splitId(resource);
  if (pattern.endsWith(':*')) return pattern.slice(0, -2) === kind;
  return !pattern.includes(':') && pattern === name;
}

function splitId(resource: string): [string, string] {
  const colon = resource.indexOf(':');
  return [resource.slice(0, colon), resource.slice(colon + 1)];
}
