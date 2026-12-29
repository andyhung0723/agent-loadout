import { DRIVERS, type DriverContext, type PlanContext } from './drivers.ts';
import { modeOrNull } from './documents.ts';
import { fateOf, filesHiddenBy, isRule, managedFiles, isOnDisk, ruleId } from './exclude-rules.ts';
import { realFile } from './git-exclude.ts';
import type { Manifest, Target } from './manifest.ts';
import { collapseHome, shellPath } from './paths.ts';
import { adapterOf } from './tools/index.ts';
import type { OwnedUnit, State } from './state.ts';
import {
  describeLocation,
  desiredUnits,
  isSetting,
  describeTwin,
  linkedSetting,
  obstacleAt,
  obstacleOnRecord,
  projectOnRecord,
  twinOf,
  unitKey,
  type Locator,
  type Unit,
} from './units.ts';
import { sha256 } from './values.ts';

export type Action =
  | 'ok'
  | 'create'
  | 'replace'
  | 'adopt'
  | 'remove'
  | 'forget'
  | 'conflict'
  | 'unresolved'
  | 'observe';

export interface PlanEntry {
  key: string;
  action: Action;
  resource: string;
  target: string;
  location: string;
  detail?: string;
  observation?: Observation;
}

export type Observation = 'match' | 'differs' | 'absent';

export interface Plan {
  entries: PlanEntry[];
  warnings: string[];
  desired: Map<string, Unit>;
  owned: Record<string, OwnedUnit>;
}

export const CHANGING_ACTIONS: ReadonlySet<Action> = new Set([
  'create',
  'replace',
  'adopt',
  'remove',
  'forget',
]);

export const BLOCKED_ACTIONS: ReadonlySet<Action> = new Set(['conflict', 'unresolved']);

/** `select` narrows the plan (`--only`); other pending changes stay pending for a later run. */
export async function buildPlan(
  manifest: Manifest,
  state: State,
  context: PlanContext,
  select: (entries: PlanEntry[]) => PlanEntry[] = (entries) => entries,
): Promise<Plan> {
  const units = await desiredUnits(manifest, context.secrets);
  const rules = desiredRules(units, state);
  const desired = new Map([...units, ...rules].map((unit) => [unit.key, unit]));
  const files: PlanEntry[] = [];
  const unneededRules: PlanEntry[] = [];

  for (const unit of units) {
    files.push(await planDesired(unit, state.units[unit.key], context));
  }
  for (const [key, owned] of Object.entries(state.units)) {
    if (desired.has(key)) continue;
    (isRule(owned) ? unneededRules : files).push(
      await planOrphan(key, owned, manifest.targets, context),
    );
  }

  const selected = new Set(select([...files, ...unneededRules]));
  const waiting = files
    .filter((entry) => !desired.has(entry.key) && !selected.has(entry))
    .map(({ key }) => state.units[key]!);
  const holders = [
    ...units.filter((unit) => !obstacleAt(unit, unit.project)),
    ...waiting.filter((record) => !obstacleOnRecord(record, manifest.targets)),
  ];
  const selectedFiles = files
    .filter((entry) => selected.has(entry))
    .map((entry) => withoutTwin(entry, state.units[entry.key], holders));
  const plan = { desired, owned: state.units };
  return {
    ...plan,
    entries: [
      ...selectedFiles,
      ...(await planRules(rules, selectedFiles, plan, context)),
      ...settleRules(unneededRules, selected, selectedFiles, plan),
    ],
    warnings: await collectWarnings(manifest, units, files, context),
  };
}

/** One unit per exclude line. A line already on record keeps the key and path it has there. */
function desiredRules(units: Unit[], state: State): Unit[] {
  const recorded = new Map(
    Object.entries(state.units)
      .filter(([, unit]) => isRule(unit))
      .map(([key, { file, ...unit }]) => [ruleId({ file, ...unit }), { key, file }]),
  );
  const rules = new Map<string, Unit>();
  for (const { hiddenBy, problem, resource, target } of units) {
    if (!hiddenBy || problem || rules.has(ruleId(hiddenBy))) continue;
    const value = hiddenBy.pointer[0]!;
    rules.set(ruleId(hiddenBy), {
      ...hiddenBy,
      key: unitKey(hiddenBy, resource),
      ...recorded.get(ruleId(hiddenBy)),
      ...{ resource, target, value, fingerprint: sha256(value) },
    });
  }
  return [...rules.values()];
}

type Known = Pick<Plan, 'desired' | 'owned'>;

const locatorOf = ({ desired, owned }: Known, { key }: PlanEntry): Locator =>
  desired.get(key) ?? owned[key]!;

/** The lines the selected files need, listed under the first resource that needs them. */
async function planRules(
  rules: Unit[],
  files: PlanEntry[],
  plan: Known,
  context: DriverContext,
): Promise<PlanEntry[]> {
  const needing = new Map<string, PlanEntry>();
  for (const entry of files.toReversed()) {
    const hiddenBy = plan.desired.get(entry.key)?.hiddenBy;
    if (hiddenBy) needing.set(ruleId(hiddenBy), entry);
  }
  const entries: PlanEntry[] = [];
  for (const rule of rules) {
    const owned = plan.owned[rule.key];
    const first = needing.get(ruleId(rule)) ?? (owned && files.find(isHiddenBy(rule, plan)));
    if (!first) continue;
    const { resource, target } = first;
    entries.push({ ...(await planDesired(rule, owned, context)), resource, target });
  }
  return entries;
}

/** Lines nothing asks for any more, once the selected files are gone. */
function settleRules(
  rules: PlanEntry[],
  selected: ReadonlySet<PlanEntry>,
  files: PlanEntry[],
  plan: Known,
): PlanEntry[] {
  const leaving = new Map(
    files
      .filter(({ action }) => action === 'remove' || action === 'forget' || action === 'observe')
      .map((entry) => [entry.key, entry]),
  );
  const staying = Object.entries(plan.owned).filter(([key]) => !leaving.has(key));
  const managed = managedFiles(Object.fromEntries(staying));
  const gone = new Set(
    [...leaving.values()]
      .filter((entry) => entry.action === 'remove' && locatorOf(plan, entry).pointer.length === 0)
      .map((entry) => realFile(locatorOf(plan, entry).file)),
  );
  return rules.flatMap((entry): PlanEntry[] => {
    const rule = plan.owned[entry.key]!;
    if (!selected.has(entry) && !files.some(isHiddenBy(rule, plan))) return [];
    if (entry.action === 'forget') return [entry];
    const isLeft = (file: string) => !gone.has(file) && isOnDisk(file);
    return [{ ...entry, ...fateOf(rule, managed, isLeft) }];
  });
}

function isHiddenBy(rule: Locator, plan: Known): (entry: PlanEntry) => boolean {
  const hidden = new Set(filesHiddenBy(rule));
  return (entry) => hidden.has(realFile(locatorOf(plan, entry).file));
}

async function planDesired(
  unit: Unit,
  owned: OwnedUnit | undefined,
  context: DriverContext,
): Promise<PlanEntry> {
  const entry = (action: Action, detail?: string): PlanEntry => ({
    key: unit.key,
    action,
    resource: unit.resource,
    target: unit.target,
    location: describeLocation(unit),
    ...(detail ? { detail } : {}),
  });

  if (unit.observe) return observeEntry(unit, context, entry);
  if (unit.obstacle) return entry('conflict', unit.obstacle);
  if (unit.problem) return entry('unresolved', unit.problem);

  const observed = await DRIVERS[unit.driver].inspect(
    unit,
    { desired: unit.fingerprint, recorded: owned?.fingerprint },
    context,
  );
  const write = (action: Action) =>
    unit.withheld ? entry('unresolved', unit.withheld) : entry(action);
  switch (observed.state) {
    case 'missing':
      return write('create');
    case 'desired':
      return entry(owned ? 'ok' : 'adopt');
    case 'recorded':
      return write('replace');
    case 'other':
      return entry(
        'conflict',
        owned ? `modified outside loadout: ${observed.detail}` : `unmanaged: ${observed.detail}`,
      );
  }
}

const OBSERVATION_DETAIL: Record<Observation, string> = {
  match: 'present, matches manifest',
  differs: 'present, differs from manifest',
  absent: 'not present',
};

async function observeEntry(
  unit: Unit,
  context: DriverContext,
  entry: (action: Action, detail?: string) => PlanEntry,
): Promise<PlanEntry> {
  const observed = await DRIVERS[unit.driver].inspect(unit, { desired: unit.fingerprint }, context);
  const observation: Observation =
    observed.state === 'missing' ? 'absent' : observed.state === 'desired' ? 'match' : 'differs';
  return { ...entry('observe', OBSERVATION_DETAIL[observation]), observation };
}

/**
 * Earlier versions wrote through links that leave the project, so what they left is still removed
 * there. A settings file that became a link is one loadout never wrote to.
 */
async function planOrphan(
  key: string,
  owned: OwnedUnit,
  targets: Target[],
  context: DriverContext,
): Promise<PlanEntry> {
  const base = {
    key,
    resource: owned.resource,
    target: owned.target,
    location: describeLocation(owned),
  };
  const link = projectOnRecord(owned, targets) !== undefined && linkedSetting(owned);
  if (link) return { ...base, action: 'forget', detail: `left as is, ${link}` };

  const observed = await DRIVERS[owned.driver].inspect(
    owned,
    { recorded: owned.fingerprint },
    context,
  );
  if (observed.state === 'recorded') return { ...base, action: 'remove' };
  const detail =
    observed.state === 'missing' ? 'already gone' : 'changed outside loadout, left as is';
  return { ...base, action: 'forget', detail };
}

/** What links put in one place is only removed once nobody else has it, now or on record. */
function withoutTwin(entry: PlanEntry, owned: OwnedUnit | undefined, holders: Locator[]) {
  if (entry.action !== 'remove' || !owned) return entry;
  const alike = holders.filter((holder) => isSetting(holder) === isSetting(owned));
  const twin = twinOf(
    owned,
    alike.map(({ file }) => file),
  );
  if (!twin) return entry;
  return {
    ...entry,
    action: 'forget' as const,
    detail: `left as is, ${describeTwin(owned, twin)}`,
  };
}

async function collectWarnings(
  manifest: Manifest,
  units: Unit[],
  entries: PlanEntry[],
  context: DriverContext,
): Promise<string[]> {
  const warnings: string[] = [];
  for (const target of manifest.targets) {
    const adapter = adapterOf(target.tool);
    if (adapter.warnings)
      warnings.push(...(await adapter.warnings(target, units, entries, context)));
  }
  return [...warnings, ...(await readableSecretWarnings(units))];
}

const READABLE_BY_OTHERS = 0o044;

async function readableSecretWarnings(units: Unit[]): Promise<string[]> {
  const files = new Set(units.filter((unit) => unit.holdsSecret).map((unit) => unit.file));
  const warnings: string[] = [];
  for (const file of files) {
    const mode = await modeOrNull(file);
    if (mode === null || (mode & READABLE_BY_OTHERS) === 0) continue;
    warnings.push(
      `${collapseHome(file)} holds secrets and other users can read it — run: chmod 600 ${shellPath(file)}`,
    );
  }
  return warnings;
}
