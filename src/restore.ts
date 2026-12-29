import { readFile } from 'node:fs/promises';
import { writeAtomic } from './documents.ts';
import { DRIVERS, type DriverContext, type Snapshot } from './drivers.ts';
import type { Journal, JournalEntry } from './journal.ts';
import { fateOf, filesHiddenBy, isOnDisk, isRule, managedFiles } from './exclude-rules.ts';
import { realFile } from './git-exclude.ts';
import { describeLink, isLinkIntoRepository } from './links.ts';
import type { Target } from './manifest.ts';
import { filterOnly } from './only.ts';
import { FileError } from './parse-file.ts';
import type { OwnedUnit, State } from './state.ts';
import { describeTwin, isSetting, obstacleOnRecord, twinOf } from './units.ts';
import { fingerprintOf, sha256, stableStringify } from './values.ts';

export interface RestoreResult {
  key: string;
  resource: string;
  target: string;
  /** What restoring does on disk: `undo <action>` or `ownership only`. */
  effect: string;
  error?: string;
}

export interface RestoreOutcome {
  results: RestoreResult[];
  state: State;
  journal: JournalEntry[];
  /**
   * none: the run didn't edit the manifest · restored · restorable: would be (dry run, or held
   * back by --only) · unchanged: already the old text · diverged: edited since, left alone.
   */
  manifest: 'none' | 'restored' | 'restorable' | 'unchanged' | 'diverged';
}

/** What a restore works on: `units` is the ownership so far, `journal` what was undone. */
interface Undo {
  context: DriverContext;
  dryRun: boolean;
  before: State['units'];
  units: State['units'];
  results: Map<JournalEntry, RestoreResult>;
  journal: JournalEntry[];
}

/**
 * Undo a journaled run, newest change first. An entry is restored only while its location still
 * holds what the run wrote; anything changed since is reported and left alone, like a conflict.
 */
export async function restoreRun(
  journal: Journal,
  state: State,
  context: DriverContext,
  options: { only?: string[]; dryRun: boolean; targets?: Target[] },
): Promise<RestoreOutcome> {
  const { files: chosen, rules } = entriesToUndo(journal, options.only);
  const undo: Undo = {
    context,
    dryRun: options.dryRun,
    before: state.units,
    units: { ...state.units },
    results: new Map([...chosen, ...rules].map((entry) => [entry, resultOf(entry)])),
    journal: [],
  };
  const targets = options.targets ?? [];
  const settings = [...Object.values(state.units), ...chosen.map(ownedBy)]
    .filter((record) => isSetting(record) && !obstacleOnRecord(record, targets))
    .map(({ file }) => file);
  const blocked = new Map(
    chosen.flatMap((entry) => {
      const obstacle = entry.change && obstacleTo(entry, targets, settings);
      return obstacle ? [[entry, obstacle]] : [];
    }),
  );
  for (const [entry, obstacle] of blocked) undo.results.get(entry)!.error = obstacle;
  const files = chosen.filter((entry) => !blocked.has(entry));
  await readSettings(files, context);

  // Same order as apply: a rule comes back before its file does, and leaves after it.
  const lines = await bringBackRules(rules, files, [...blocked.keys()], undo);
  const gone = await undoFiles(files, lines.failed, undo);
  await settleRules(rules, lines, gone, undo);

  const results = [...undo.results.values()];
  if (options.dryRun) {
    return { results, state, journal: [], manifest: await restoreManifest(journal, false) };
  }
  const write =
    options.only === undefined && (undo.journal.length > 0 || journal.entries.length === 0);
  return {
    results,
    state: { ...state, units: undo.units },
    journal: undo.journal,
    manifest: await restoreManifest(journal, write),
  };
}

/** Fails on a file that can't be parsed while nothing has been put back yet. */
async function readSettings(files: JournalEntry[], context: DriverContext): Promise<void> {
  for (const { change, locator } of files) {
    if (!change || !isSetting(locator)) continue;
    try {
      await DRIVERS[locator.driver].capture(locator, undefined, context);
    } catch (error) {
      if (error instanceof FileError) throw error;
    }
  }
}

function ownedBy({ ownedBefore, ownedAfter }: JournalEntry): OwnedUnit {
  return (ownedAfter ?? ownedBefore)!;
}

/** A link that was not there during the run can take the file, or a secret in it, elsewhere. */
function obstacleTo(
  entry: JournalEntry,
  targets: Target[],
  settings: string[],
): string | undefined {
  const { locator, change, ownedBefore } = entry;
  const obstacle = obstacleOnRecord(ownedBy(entry), targets);
  if (obstacle) return obstacle;
  const twin = isSetting(locator) && twinOf(locator, settings);
  if (twin) return `left as is, ${describeTwin(locator, twin)}`;

  const mayHoldSecret = change?.before.value !== undefined && ownedBefore?.holdsSecret !== false;
  return isSetting(locator) && mayHoldSecret && isLinkIntoRepository(locator.file)
    ? `${describeLink(locator.file)} in a repository, and the old value can hold a secret`
    : undefined;
}

/** `--only` picks files; the exclude lines that hide them come along, whoever they are listed under. */
function entriesToUndo(journal: Journal, only?: string[]) {
  const chosen = new Set(filterOnly(journal.entries, only));
  const files = journal.entries
    .filter((entry) => chosen.has(entry) && !isRule(entry.locator))
    .reverse();
  const paths = new Set(files.map((entry) => realFile(entry.locator.file)));
  const rules = journal.entries.filter(
    (entry) =>
      isRule(entry.locator) &&
      (chosen.has(entry) || filesHiddenBy(entry.locator).some((file) => paths.has(file))),
  );
  return { files, rules };
}

function resultOf({ key, resource, target, action, change, locator }: JournalEntry): RestoreResult {
  const effect = change && !isRule(locator) ? `undo ${action}` : 'ownership only';
  return { key, resource, target, effect };
}

/** Puts back the lines that were on record before the run, or that a returning file needs. */
async function bringBackRules(
  rules: JournalEntry[],
  files: JournalEntry[],
  blocked: JournalEntry[],
  undo: Undo,
) {
  const returning = new Set(
    files
      .filter(({ change }) => change?.before.value !== undefined)
      .map(({ locator }) => realFile(locator.file)),
  );
  const blockedPaths = new Set(blocked.map(({ locator }) => realFile(locator.file)));
  const wasPresent = new Set<JournalEntry>();
  const isPresent = new Set<JournalEntry>();
  const failed = new Set<string>();
  for (const entry of rules) {
    const { key, locator, ownedBefore } = entry;
    try {
      const hidden = filesHiddenBy(locator);
      if (hidden.some((file) => blockedPaths.has(file)) && !hidden.some((f) => returning.has(f))) {
        throw new Error('left as is, like the file it hides');
      }
      const line = await DRIVERS.line.capture(locator, undefined, undo.context);
      if (line.value !== undefined) {
        wasPresent.add(entry);
        isPresent.add(entry);
      } else if (ownedBefore || hidden.some((file) => returning.has(file))) {
        if (!undo.dryRun) await DRIVERS.line.revert(locator, {}, lineOf(entry), undo.context);
        isPresent.add(entry);
        undo.results.get(entry)!.effect = `undo ${entry.action}`;
        undo.units[key] = { ...(ownedBefore ?? recordOf(entry)), added: true };
        continue;
      }
      // What an old run knew is no proof that a line found here now is still loadout's own.
      if (ownedBefore) undo.units[key] = { ...ownedBefore, added: undo.units[key]?.added };
    } catch (error) {
      undo.results.get(entry)!.error = (error as Error).message;
      for (const file of filesHiddenBy(locator)) failed.add(file);
    }
  }
  return { wasPresent, isPresent, failed };
}

/** Returns the files that are no longer there, or would not be after a real run. */
async function undoFiles(
  files: JournalEntry[],
  withoutRule: ReadonlySet<string>,
  { context, dryRun, units, results, ...undo }: Undo,
): Promise<Set<string>> {
  const reverted: JournalEntry[] = [];
  for (const entry of files) {
    const { change, locator } = entry;
    try {
      if (change) {
        const { before, after } = change;
        const driver = DRIVERS[locator.driver];
        const current = await driver.capture(locator, fingerprintFor(after.value), context);
        if (stableStringify(current.value) !== stableStringify(after.value)) {
          throw new Error('changed since that run, left as is');
        }
        if (before.value !== undefined && withoutRule.has(realFile(locator.file))) {
          throw new Error('not restored: its git exclude rule could not be added');
        }
        if (!dryRun) await driver.revert(locator, after, before, context);
      }
      reverted.push(entry);
    } catch (error) {
      results.get(entry)!.error = (error as Error).message;
    }
  }

  const failedFiles = dryRun ? new Map() : await context.documents.flush(context.backup);
  const gone = new Set<string>();
  for (const entry of reverted) {
    const { key, change, locator, ownedBefore } = entry;
    const failure = failedFiles.get(locator.file);
    if (failure) {
      results.get(entry)!.error = failure;
      continue;
    }
    if (ownedBefore) units[key] = ownedBefore;
    else delete units[key];
    undo.journal.push({
      ...entry,
      action: 'restore',
      ...(change ? { change: { before: change.after, after: change.before } } : {}),
      ownedBefore: entry.ownedAfter,
      ownedAfter: ownedBefore,
    });
    if (change && change.before.value === undefined && locator.pointer.length === 0) {
      gone.add(realFile(locator.file));
    }
  }
  return gone;
}

async function settleRules(
  rules: JournalEntry[],
  { wasPresent, isPresent }: Record<'wasPresent' | 'isPresent', Set<JournalEntry>>,
  gone: ReadonlySet<string>,
  { context, dryRun, units, results, ...undo }: Undo,
): Promise<void> {
  const managed = managedFiles(units);
  const isLeft = (file: string) => !gone.has(file) && isOnDisk(file);
  const touched = new Set(
    undo.journal.filter(({ change }) => change).map(({ locator }) => realFile(locator.file)),
  );
  for (const entry of rules) {
    const { key, locator, ownedBefore } = entry;
    const result = results.get(entry)!;
    try {
      const owned = units[key];
      const fate = owned && !result.error ? fateOf(owned, managed, isLeft) : undefined;
      if (fate?.action === 'remove') {
        if (!dryRun) await DRIVERS.line.revert(locator, lineOf(entry), {}, context);
        isPresent.delete(entry);
        result.effect = `undo ${entry.action}`;
      } else if (fate && !ownedBefore) {
        result.effect = `kept, ${fate.detail}`;
      }
      if (fate && fate.action !== 'ok') delete units[key];
    } catch (error) {
      result.error = (error as Error).message;
    }

    // Undoing this undo has to find the line of every file it changed, even one that failed here.
    if (result.error && !filesHiddenBy(locator).some((file) => touched.has(file))) continue;
    const { change, ...undone } = entry;
    undo.journal.push({
      ...undone,
      action: 'restore',
      ...(isPresent.has(entry) === wasPresent.has(entry)
        ? {}
        : {
            change: isPresent.has(entry)
              ? { before: {}, after: lineOf(entry) }
              : { before: lineOf(entry), after: {} },
          }),
      ownedBefore: undo.before[key] ?? null,
      ownedAfter: units[key] ?? null,
    });
  }
}

function recordOf({ locator, resource, target }: JournalEntry): OwnedUnit {
  return { ...locator, resource, target, fingerprint: sha256(locator.pointer[0]!) };
}

function lineOf({ locator }: JournalEntry): Snapshot {
  return { value: locator.pointer[0] };
}

/** json-item looks its item up by fingerprint; the others ignore it. */
function fingerprintFor(value: unknown): string | undefined {
  return value === undefined ? undefined : fingerprintOf(value);
}

/**
 * A toggle run also edited the manifest. Put the old text back only when the file is still what
 * the toggle wrote, so later hand edits are never lost.
 */
async function restoreManifest(
  journal: Journal,
  write: boolean,
): Promise<RestoreOutcome['manifest']> {
  if (!journal.manifest) return 'none';
  const { path, before, after } = journal.manifest;
  const current = await readFile(path, 'utf8').catch(() => null);
  if (current === before) return 'unchanged';
  if (current !== after) return 'diverged';
  if (!write) return 'restorable';
  await writeAtomic(path, before);
  return 'restored';
}
