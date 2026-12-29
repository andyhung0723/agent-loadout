import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { renderAgent } from './agent-render.ts';
import {
  configKey,
  ManifestError,
  resourceId,
  type Manifest,
  type Resource,
  type Target,
} from './manifest.ts';
import { exclusionFor, realFile } from './git-exclude.ts';
import { exists } from './observe.ts';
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
  return withoutSharedSecrets([...byKey.values()]);
}

const COMMITTED_SECRET =
  'secrets would be written into a committed file; use "$${env:NAME}" so the tool expands ${NAME} itself';

/** A profile and a shared project can meet in one file; what the team commits decides for it. */
function withoutSharedSecrets(units: Unit[]): Unit[] {
  const committed = new Set(
    units.filter((unit) => unit.committed).map((unit) => realFile(unit.file)),
  );
  return units.map((unit) =>
    unit.holdsSecret && committed.has(realFile(unit.file))
      ? { ...unit, problem: COMMITTED_SECRET }
      : unit,
  );
}

async function resolveSecrets(unit: Unit, secrets: SecretResolver): Promise<Unit> {
  if (!VALUE_DRIVERS.has(unit.driver) || unit.problem) return unit;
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
  const make = (locator: Locator, value: unknown, fingerprint: string, problem?: string): Unit => ({
    ...locator,
    key: unitKey(locator, id),
    resource: id,
    target: target.name,
    value,
    fingerprint,
    ...(problem ? { problem } : {}),
    ...(resource.mode === 'observe' ? { observe: true } : {}),
    ...(layout.committed ? { committed: true } : {}),
  });
  const valueUnit = (locator: Locator, value: unknown) =>
    make(locator, value, fingerprintOf(value));
  /** Keeps files loadout puts in a repository out of `git status`. */
  const excluded = (units: Unit[]): Unit[] =>
    units.map((unit) => {
      const relative = path.relative(target.dir, unit.file);
      if (!layout.untracked || relative.startsWith('..') || path.isAbsolute(relative)) return unit;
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
