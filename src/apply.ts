import { DRIVERS, type DriverContext, type Snapshot } from './drivers.ts';
import type { JournalEntry } from './journal.ts';
import { BLOCKED_ACTIONS, type Plan, type PlanEntry } from './planner.ts';
import { filesHiddenBy, isOnDisk, isRule, ruleId } from './exclude-rules.ts';
import { realFile } from './git-exclude.ts';
import { isSameOwnership, type State } from './state.ts';
import { isSetting, type Locator } from './units.ts';

export interface ApplyResult {
  entry: PlanEntry;
  error?: string;
}

/** Kept out of ApplyResult: snapshots can hold resolved secrets and results are printed. */
type Change = { before: Snapshot; after: Snapshot };

export async function applyPlan(
  plan: Plan,
  state: State,
  context: DriverContext,
): Promise<{ state: State; results: ApplyResult[]; journal: JournalEntry[] }> {
  const changes = new Map<string, Change>();
  const errors = new Map<string, string>();
  const run = async (entries: PlanEntry[], obstacle: (entry: PlanEntry) => string | undefined) => {
    for (const entry of entries) {
      const blocked = obstacle(entry);
      if (blocked) {
        errors.set(entry.key, blocked);
        continue;
      }
      try {
        const change = await execute(plan, entry, context);
        if (change) changes.set(entry.key, change);
      } catch (error) {
        errors.set(entry.key, (error as Error).message);
      }
    }
  };

  // A file is only written once its exclude rule is in place, and only shown to git once it is
  // gone, so a failure halfway never leaves a personal file in `git status`.
  const rules = plan.entries.filter((entry) => isRule(locatorOf(plan, entry)));
  const files = plan.entries.filter((entry) => !rules.includes(entry));
  const dropped = rules.filter(({ action }) => action === 'remove' || action === 'forget');
  const needed = rules.filter((entry) => !dropped.includes(entry));

  await run(needed, () => undefined);
  const missingRules = new Set(
    needed
      .filter(({ key, action }) => errors.has(key) || BLOCKED_ACTIONS.has(action))
      .map((entry) => ruleId(locatorOf(plan, entry))),
  );
  await run(files, ({ key, action }) => {
    const hiddenBy = plan.desired.get(key)?.hiddenBy;
    const isWritten = action === 'create' || action === 'replace';
    return isWritten && hiddenBy && missingRules.has(ruleId(hiddenBy))
      ? 'not written: its git exclude rule could not be added'
      : undefined;
  });
  const failedFiles = await context.documents.flush(
    context.backup,
    new Set([...plan.desired.values()].filter((unit) => unit.committed).map((unit) => unit.file)),
  );
  for (const entry of files) {
    const failure = failedFiles.get(locatorOf(plan, entry).file);
    if (failure && !errors.has(entry.key)) errors.set(entry.key, failure);
  }
  const stuck = new Set(
    files
      .filter(({ key }) => errors.has(key))
      .map((entry) => realFile(locatorOf(plan, entry).file)),
  );
  await run(dropped, (entry) => {
    const left = filesHiddenBy(locatorOf(plan, entry)).find(
      (file) => stuck.has(file) || (entry.action === 'remove' && isOnDisk(file)),
    );
    return left && `kept, still hides ${left}`;
  });

  const touched = new Set(
    files
      .filter(({ key }) => changes.has(key) && !errors.has(key))
      .map((entry) => realFile(locatorOf(plan, entry).file)),
  );
  /** Restoring a file later has to find its line, even if this run left it alone or failed on it. */
  const hidesTouched = (entry: PlanEntry) =>
    rules.includes(entry) &&
    filesHiddenBy(locatorOf(plan, entry)).some((file) => touched.has(file));

  const units = { ...state.units };
  const journal: JournalEntry[] = [];
  for (const entry of plan.entries) {
    const hasFailed = errors.has(entry.key);
    if (hasFailed && !hidesTouched(entry)) continue;
    const change = changes.get(entry.key);
    const ownedBefore = units[entry.key] ?? null;
    if (!hasFailed) recordOwnership(plan, entry, units, change !== undefined);
    const ownedAfter = units[entry.key] ?? null;
    const isUnchanged = !change && isSameOwnership(ownedBefore, ownedAfter);
    if (isUnchanged && !hidesTouched(entry)) continue;
    const { driver, file, pointer } = locatorOf(plan, entry);
    journal.push({
      key: entry.key,
      action: entry.action,
      resource: entry.resource,
      target: entry.target,
      locator: { driver, file, pointer },
      ...(change ? { change } : {}),
      ownedBefore,
      ownedAfter,
    });
  }
  const results = plan.entries.map((entry) => {
    const error = errors.get(entry.key);
    return { entry, ...(error ? { error } : {}) };
  });
  return { state: { ...state, units }, results, journal };
}

async function execute(
  plan: Plan,
  entry: PlanEntry,
  context: DriverContext,
): Promise<Change | undefined> {
  switch (entry.action) {
    case 'create':
    case 'replace': {
      const unit = plan.desired.get(entry.key)!;
      const driver = DRIVERS[unit.driver];
      const recorded = plan.owned[entry.key]?.fingerprint;
      const before = await driver.capture(unit, recorded, context);
      if (isRule(unit) && before.value !== undefined) return undefined;
      await driver.put(unit, recorded, context);
      return { before, after: await driver.capture(unit, unit.fingerprint, context) };
    }
    case 'remove': {
      const owned = plan.owned[entry.key]!;
      const driver = DRIVERS[owned.driver];
      const before = await driver.capture(owned, owned.fingerprint, context);
      if (isRule(owned) && before.value === undefined) return undefined;
      await driver.remove(owned, owned.fingerprint, context);
      return { before, after: {} };
    }
    case 'ok':
    case 'adopt':
    case 'forget':
    case 'conflict':
    case 'unresolved':
    case 'observe':
      return undefined;
  }
}

function recordOwnership(
  plan: Plan,
  entry: PlanEntry,
  units: State['units'],
  changed: boolean,
): void {
  switch (entry.action) {
    case 'create':
    case 'replace':
    case 'adopt':
    case 'ok': {
      const unit = plan.desired.get(entry.key);
      if (!unit) return;
      const { driver, file, pointer, resource, target, fingerprint, project } = unit;
      const added = isRule(unit) && (changed || units[entry.key]?.added);
      units[entry.key] = {
        ...{ driver, file, pointer, resource, target, fingerprint },
        ...(added ? { added } : {}),
        ...(isRule(unit) ? {} : { project: project ?? null }),
        ...(isSetting(unit) ? { holdsSecret: unit.holdsSecret ?? false } : {}),
      };
      return;
    }
    case 'remove':
    case 'forget':
    case 'observe':
      delete units[entry.key];
      return;
    case 'conflict':
    case 'unresolved':
      return;
  }
}

function locatorOf(plan: Plan, { key }: PlanEntry): Locator {
  return plan.desired.get(key) ?? plan.owned[key]!;
}
