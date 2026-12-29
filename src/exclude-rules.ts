import { lstatSync } from 'node:fs';
import { hiddenFiles, realFile } from './git-exclude.ts';
import type { OwnedUnit, State } from './state.ts';
import type { Locator } from './units.ts';

/**
 * An exclude line has one record however many resources need it: hooks share a settings file, and
 * a checkout shares its exclude file with every worktree. So nobody asks who owns a line. It goes
 * when loadout wrote it and none of the files it hides is left, in any checkout.
 */
export function isRule(locator: Pick<Locator, 'driver'>): boolean {
  return locator.driver === 'line';
}

export function filesHiddenBy({ file, pointer }: Locator): string[] {
  return hiddenFiles({ file, line: pointer[0]! });
}

/** The same line, whichever path led to the exclude file. */
export function ruleId({ file, pointer }: Locator): string {
  return `${realFile(file)}#${pointer[0]}`;
}

export function managedFiles(units: State['units']): Set<string> {
  return new Set(
    Object.values(units)
      .filter((unit) => !isRule(unit))
      .map((unit) => realFile(unit.file)),
  );
}

export function isOnDisk(file: string): boolean {
  return lstatSync(file, { throwIfNoEntry: false }) !== undefined;
}

export interface Fate {
  /** ok: still recorded · forget: the line stays, as the user's own · remove: the line goes. */
  action: 'ok' | 'forget' | 'remove';
  detail?: string;
}

/** What becomes of a recorded line that nothing in the manifest asks for. */
export function fateOf(
  rule: OwnedUnit,
  managed: ReadonlySet<string>,
  isLeft: (file: string) => boolean = isOnDisk,
): Fate {
  const files = filesHiddenBy(rule);
  const kept = files.find((file) => managed.has(file));
  if (kept) return { action: 'ok', detail: `still hides ${kept}` };
  const left = files.find(isLeft);
  if (left) return { action: 'forget', detail: `still hides ${left}` };
  return rule.added
    ? { action: 'remove' }
    : { action: 'forget', detail: 'not known to be added by loadout, left as is' };
}
