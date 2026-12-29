import type { Resource } from './manifest.ts';
import {
  findSecretsIn,
  mapResourceStrings,
  replaceSpans,
  scanResource,
  type Context,
  type Finding,
} from './secret-scan.ts';
import type { SecretScheme } from './secrets.ts';

export const KEYCHAIN_PREFIX = 'agent-loadout/';

export interface ExtractedSecret {
  scheme: SecretScheme;
  /** Keychain service or environment variable name. */
  name: string;
  value: string;
  resources: string[];
}

export interface SecretExtraction {
  resources: Resource[];
  secrets: ExtractedSecret[];
}

/**
 * Replace every confidently detected secret with a reference. One value used in several
 * resources (the same API key in two profiles) becomes one reference.
 */
export function extractSecrets(resources: Resource[], scheme: SecretScheme): SecretExtraction {
  const byValue = new Map<string, ExtractedSecret>();
  const taken = new Set<string>();

  const rewritten = resources.map((resource) => {
    const scanned = scanResource(resource);
    const known = new Set(scanned.filter(isConfident).map(({ value }) => value));
    if (known.size === 0) return resource;

    const findings: Finding[] = [];
    const find = (text: string, context: Context) =>
      findSecretsIn(text, context, known).filter(isConfident);
    mapResourceStrings(resource, (text, context) => {
      findings.push(...find(text, context));
      return text;
    });

    const fresh = findings.filter((finding) => !byValue.has(finding.value));
    const distinct = new Set(fresh.map((finding) => finding.value)).size;
    fresh.forEach((finding, index) => {
      if (byValue.has(finding.value)) return;
      const isSafe = (hint: string) => !scanned.some(({ value }) => hint.includes(value));
      const label = finding.hint && isSafe(finding.hint) ? finding.hint : String(index + 1);
      const qualifier = distinct > 1 ? label : undefined;
      const base = referenceName(scheme, resource.name, qualifier);
      let name = base;
      for (let n = 2; taken.has(name); n++) name = `${base}${scheme === 'env' ? '_' : '-'}${n}`;
      taken.add(name);
      byValue.set(finding.value, { scheme, name, value: finding.value, resources: [] });
    });
    for (const { value } of findings) {
      const { resources: users } = byValue.get(value)!;
      if (!users.includes(resource.name)) users.push(resource.name);
    }

    return mapResourceStrings(resource, (text, context) =>
      replaceSpans(
        text,
        find(text, context),
        ({ value }) => `\${${scheme}:${byValue.get(value)!.name}}`,
      ),
    );
  });

  return { resources: rewritten, secrets: [...byValue.values()] };
}

function isConfident(finding: Finding): boolean {
  return finding.confidence !== 'suspected';
}

function referenceName(scheme: SecretScheme, resource: string, qualifier?: string): string {
  if (scheme === 'keychain') {
    // A reference can hold neither spaces nor braces.
    const readable = resource.replace(/[\s{}]+/g, '-');
    return `${KEYCHAIN_PREFIX}${readable}${qualifier ? `/${slug(qualifier).toLowerCase()}` : ''}`;
  }
  const parts = ['LOADOUT', resource, ...(qualifier ? [qualifier] : [])];
  return parts.map((part) => slug(part).toUpperCase()).join('_');
}

function slug(text: string): string {
  return text.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}
