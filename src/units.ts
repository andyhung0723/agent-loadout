import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { renderAgent } from './agent-render.ts';
import {
  configKey,
  isProject,
  ManifestError,
  resourceId,
  type Manifest,
  type Resource,
  type Target,
} from './manifest.ts';
import { exclusionFor, realFile } from './git-exclude.ts';
import {
  describeLink,
  isInside,
  isLink,
  isLinkIntoRepository,
  leadsTo,
  linkLeaving,
  linkToNoFile,
} from './links.ts';
import { exists } from './observe.ts';
import { collapseHome } from './paths.ts';
import type { OwnedUnit } from './state.ts';
import { selectTargets } from './selector.ts';
import type { Layout } from './layout.ts';
import { adapterOf, layoutOf, supports } from './tools/index.ts';
import { describeRef, findRefs, interpolate, type SecretResolver } from './secrets.ts';
import { treeHash } from './tree.ts';
import { fingerprintOf, sha256 } from './values.ts';

export type DriverName =
  'link' | 'copy' | 'file' | 'json-key' | 'json-item' | 'toml-table' | 'line';

export interface Locator {
  driver: DriverName;
  file: string;
  pointer: string[];
}

export interface Unit extends Locator {
  key: string;
  resource: string;
  target: string;
  value: unknown;
  fingerprint: string;
  problem?: string;
  observe?: boolean;
  /** Its file is committed to a repository: resolved secrets must not go in. */
  committed?: boolean;
  /** The value has a secret resolved into it. */
  holdsSecret?: boolean;
  /** The exclude line that keeps its file out of `git status`. */
  hiddenBy?: Locator;
  /** The project folder its file is in. */
  project?: string;
  /** A link would take it somewhere else, so nothing may be written there. */
  obstacle?: string;
  /** Why the value can stay where it already is, but may not be written. */
  withheld?: string;
}

export { supports } from './tools/index.ts';

export function unitKey(locator: Locator, resource: string): string {
  const base = `${locator.driver}:${locator.file}`;
  const withPointer = locator.pointer.length ? `${base}#${locator.pointer.join('/')}` : base;
  return locator.driver === 'json-item' ? `${withPointer}@${resource}` : withPointer;
}

export function describeLocation(locator: Locator): string {
  return locator.pointer.length ? `${locator.file} ${locator.pointer.join('.')}` : locator.file;
}

const VALUE_DRIVERS: ReadonlySet<DriverName> = new Set(['json-key', 'json-item', 'toml-table']);

/** Whether it is a value in a settings file, rather than a file of its own. */
export function isSetting({ driver }: Pick<Locator, 'driver'>): boolean {
  return VALUE_DRIVERS.has(driver);
}

/** The folder of the project the file is in; a project can also have settings in a profile. */
export function projectOf(target: Target | undefined, file: string): string | undefined {
  return target && isProject(target) && isInside(file, target.dir) ? target.dir : undefined;
}

/**
 * Links must not take a write somewhere the user doesn't expect. In a project they may come with
 * the repository, so they have to stay inside it and a settings file can't be one. In a profile
 * they are the user's own, like one to a dotfiles repository, and are followed.
 */
export function obstacleAt(locator: Locator, project: string | undefined): string | undefined {
  if (project !== undefined) return linkLeaving(project, locator.file) ?? linkedSetting(locator);
  return isSetting(locator) ? linkToNoFile(locator.file) : undefined;
}

/**
 * The project a file on record is in. Older records don't name one, and their target can be gone or
 * reused; what is not known to be in a profile is taken for a project's, as those are stricter.
 */
export function projectOnRecord(record: OwnedUnit, targets: Target[]): string | undefined {
  if (record.project !== undefined) return record.project ?? undefined;
  const target = targets.find(({ name }) => name === record.target);
  const isOfTarget = target && isInside(record.file, target.dir);
  if (target && !isProject(target) && (isOfTarget || record.file === target.claudeJson)) {
    return undefined;
  }
  return isOfTarget ? target.dir : apparentProject(record.file);
}

export function obstacleOnRecord(record: OwnedUnit, targets: Target[]): string | undefined {
  return obstacleAt(record, projectOnRecord(record, targets));
}

/** Tools keep their files in a hidden folder of the project, like `.claude`. */
function apparentProject(file: string): string {
  const names = file.split(path.sep);
  const hidden = names.findLastIndex((name) => name.startsWith('.'));
  return hidden > 0 ? names.slice(0, hidden).join(path.sep) : path.dirname(file);
}

/**
 * Another of these paths that links make the same place, so that what one target drops the other
 * can still need. Settings count when the file itself is a link: only then are links followed there.
 */
export function twinOf(locator: Locator, files: string[]): string | undefined {
  const isSame = isSetting(locator)
    ? (file: string) =>
        (isLink(file) || isLink(locator.file)) && leadsTo(file) === leadsTo(locator.file)
    : (file: string) => realFile(file) === realFile(locator.file);
  return files.find((file) => file !== locator.file && isSame(file));
}

export function describeTwin(locator: Locator, twin: string): string {
  return `${collapseHome(locator.file)} is the same file as ${collapseHome(twin)}`;
}

export function linkedSetting(locator: Locator): string | undefined {
  return isSetting(locator) && isLink(locator.file)
    ? `${describeLink(locator.file)}; settings of a project are only written to a real file`
    : undefined;
}

export async function desiredUnits(manifest: Manifest, secrets: SecretResolver): Promise<Unit[]> {
  const byKey = new Map<string, Unit>();
  for (const resource of manifest.resources) {
    const targets = selectTargets(resource.to, manifest.targets).filter((target) =>
      supports(resource, target),
    );
    for (const target of targets) {
      for (const raw of await unitsFor(resource, target)) {
        const unit = await resolveSecrets(raw, secrets);
        const clash = byKey.get(unit.key);
        if (clash) {
          throw new ManifestError(
            `${unit.resource} and ${clash.resource} both claim ${describeLocation(unit)} on ${target.name}`,
          );
        }
        byKey.set(unit.key, unit);
      }
    }
  }
  return withoutSharedSecrets(withoutTwins([...byKey.values()]));
}

function withoutTwins(units: Unit[]): Unit[] {
  // A link that comes with a project must not get in the way of the profile it leads to.
  const written = units.filter((unit) => isSetting(unit) && !unit.observe && !unit.obstacle);
  const files = [...new Set(written.map(({ file }) => file))];
  return units.map((unit) => {
    const twin = written.includes(unit) && twinOf(unit, files);
    if (!twin) return unit;
    const obstacle = `${describeTwin(unit, twin)}; give each target its own`;
    return { ...unit, obstacle, hiddenBy: undefined };
  });
}

const COMMITTED_SECRET =
  'secrets would be written into a committed file; use "$${env:NAME}" so the tool expands ${NAME} itself';

/** A profile and a shared project can meet in one file; what the team commits decides for it. */
function withoutSharedSecrets(units: Unit[]): Unit[] {
  const committed = new Set(
    units.filter((unit) => unit.committed && !unit.obstacle).map(({ file }) => leadsTo(file)),
  );
  return units.map((unit) => {
    if (!unit.holdsSecret) return unit;
    if (committed.has(leadsTo(unit.file))) return { ...unit, problem: COMMITTED_SECRET };
    return isLinkIntoRepository(unit.file)
      ? { ...unit, withheld: `${describeLink(unit.file)} in a repository; ${COMMITTED_SECRET}` }
      : unit;
  });
}

async function resolveSecrets(unit: Unit, secrets: SecretResolver): Promise<Unit> {
  if (!isSetting(unit) || unit.problem) return unit;
  const holdsSecret = findRefs(unit.value).length > 0;
  if (unit.committed && holdsSecret) {
    return { ...unit, problem: COMMITTED_SECRET };
  }
  const { value, missing } = await interpolate(unit.value, secrets);
  if (missing.length > 0) {
    return { ...unit, problem: `unresolved secret ${missing.map(describeRef).join(', ')}` };
  }
  return {
    ...unit,
    value,
    fingerprint: fingerprintOf(value),
    ...(holdsSecret ? { holdsSecret } : {}),
  };
}

async function unitsFor(resource: Resource, target: Target): Promise<Unit[]> {
  const id = resourceId(resource);
  const layout = layoutOf(target);
  const make = (locator: Locator, value: unknown, fingerprint: string, problem?: string): Unit => {
    const project = projectOf(target, locator.file);
    const obstacle = obstacleAt(locator, project);
    return {
      ...locator,
      key: unitKey(locator, id),
      resource: id,
      target: target.name,
      value,
      fingerprint,
      ...(problem ? { problem } : {}),
      ...(resource.mode === 'observe' ? { observe: true } : {}),
      ...(layout.committed ? { committed: true } : {}),
      ...(project ? { project } : {}),
      ...(obstacle ? { obstacle } : {}),
    };
  };
  const valueUnit = (locator: Locator, value: unknown) =>
    make(locator, value, fingerprintOf(value));
  /** Keeps files loadout puts in a repository out of `git status`. */
  const excluded = (units: Unit[]): Unit[] =>
    units.map((unit) => {
      if (!layout.untracked || !unit.project || unit.obstacle) return unit;
      try {
        const rule = exclusionFor(unit.file);
        if (!rule || unit.observe) return unit;
        return { ...unit, hiddenBy: { driver: 'line', file: rule.file, pointer: [rule.line] } };
      } catch (error) {
        return { ...unit, problem: (error as Error).message };
      }
    });

  switch (resource.kind) {
    case 'instructions':
    case 'skill':
    case 'command': {
      const dest = linkDestination(resource.kind, configKey(resource), layout);
      if (!(await exists(resource.source))) {
        return [make({ driver: 'link', file: dest, pointer: [] }, '', '', 'source does not exist')];
      }
      if (layout.copy) {
        const hash = await treeHash(resource.source, { follow: true });
        return [make({ driver: 'copy', file: dest, pointer: [] }, resource.source, hash)];
      }
      return excluded([
        make({ driver: 'link', file: dest, pointer: [] }, resource.source, resource.source),
      ]);
    }
    case 'agent': {
      const extension = adapterOf(target.tool).agent.extension;
      const locator: Locator = {
        driver: 'file',
        file: path.join(layout.agents!, `${configKey(resource)}.${extension}`),
        pointer: [],
      };
      try {
        const content = renderAgent(
          await readFile(resource.source, 'utf8'),
          configKey(resource),
          target.tool,
        );
        return excluded([make(locator, content, sha256(content))]);
      } catch (error) {
        const problem =
          (error as NodeJS.ErrnoException).code === 'ENOENT'
            ? 'source does not exist'
            : (error as Error).message;
        return [make(locator, '', '', problem)];
      }
    }
    case 'hook':
    case 'mcp':
    case 'plugin':
    case 'marketplace': {
      const placements = adapterOf(target.tool).place(resource.kind, resource, target);
      return excluded(placements.map(({ locator, value }) => valueUnit(locator, value)));
    }
  }
}

function linkDestination(
  kind: 'instructions' | 'skill' | 'command',
  name: string,
  layout: Layout,
): string {
  switch (kind) {
    case 'instructions':
      return layout.instructions!;
    case 'skill':
      return path.join(layout.skills!, name);
    case 'command':
      return path.join(layout.commands!, `${name}.md`);
  }
}
