import { mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { readOrNull } from './documents.ts';
import { FileError, parseJson } from './parse-file.ts';
import type { DriverName, Locator } from './units.ts';
import { isPlainObject, sha256 } from './values.ts';

export interface OwnedUnit extends Locator {
  resource: string;
  target: string;
  fingerprint: string;
  /** Exclude lines only: loadout wrote the line. A record without it can't tell. */
  added?: true;
  /** The project folder the file belongs to, null in a profile. Older records lack it. */
  project?: string | null;
  /** Settings only: whether the value had a secret resolved into it. */
  holdsSecret?: boolean;
}

/** What is noted about a file along the way is no change of ownership. */
export function isSameOwnership(a: OwnedUnit | null, b: OwnedUnit | null): boolean {
  const essence = (unit: OwnedUnit | null) =>
    JSON.stringify(unit && { ...unit, project: undefined, holdsSecret: undefined });
  return essence(a) === essence(b);
}

export interface State {
  version: 3;
  units: Record<string, OwnedUnit>;
}

interface StateV2 {
  version: 2;
  units: Record<string, OwnedUnit>;
}

interface StateV1 {
  version: 1;
  links: Record<string, { resource: string; target: string; source: string }>;
}

const PLAINTEXT_FINGERPRINT_DRIVERS: ReadonlySet<DriverName> = new Set([
  'json-key',
  'json-item',
  'toml-table',
]);

export function emptyState(): State {
  return { version: 3, units: {} };
}

export async function loadState(file: string): Promise<State> {
  const text = await readOrNull(file);
  if (text === null) return emptyState();
  const parsed = parseJson(file, text) as State | StateV2 | StateV1 | null;
  const records = parsed?.version === 1 ? parsed.links : parsed?.units;
  if (!isPlainObject(records)) throw new FileError(`${file} is not a state file`);
  switch (parsed?.version) {
    case 3:
      return parsed;
    case 2:
      return migrateFromV2(parsed);
    case 1:
      return migrateFromV2(migrateFromV1(parsed));
    default:
      throw new FileError(`unsupported state version in ${file}`);
  }
}

export async function saveState(file: string, state: State): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  await writeFile(temp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  await rename(temp, file);
}

function migrateFromV2(state: StateV2): State {
  const units = Object.fromEntries(
    Object.entries(state.units).map(([key, unit]) => [
      key,
      PLAINTEXT_FINGERPRINT_DRIVERS.has(unit.driver)
        ? { ...unit, fingerprint: sha256(unit.fingerprint) }
        : unit,
    ]),
  );
  return { version: 3, units };
}

function migrateFromV1(state: StateV1): StateV2 {
  const units = Object.fromEntries(
    Object.entries(state.links).map(([dest, link]) => [
      `link:${dest}`,
      {
        driver: 'link' as const,
        file: dest,
        pointer: [],
        resource: link.resource,
        target: link.target,
        fingerprint: link.source,
      },
    ]),
  );
  return { version: 2, units };
}
