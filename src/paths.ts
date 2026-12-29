import { realpathSync as nodeRealpathSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_MANIFEST_PATH = '~/.config/agent-loadout/loadout.toml';
export const DEFAULT_STATE_PATH = '~/.local/state/agent-loadout/state.json';

export function expandHome(input: string, home = os.homedir()): string {
  if (input === '~') return home;
  if (input.startsWith('~/')) return path.join(home, input.slice(2));
  return path.resolve(input);
}

export function collapseHome(input: string, home = os.homedir()): string {
  if (input === home) return '~';
  if (input.startsWith(home + path.sep)) return '~' + input.slice(home.length);
  return input;
}

/** A path to paste into a shell: short when that is safe, quoted when it is not. */
export function shellPath(file: string): string {
  const short = collapseHome(file);
  return /^~?[\w/.@%+=:,-]+$/.test(short) ? short : `'${file.replaceAll("'", `'\\''`)}'`;
}

/**
 * Where the operating system ends up, which is where a write goes. Node's own `realpathSync` drops
 * a `..` in a link before it follows the link in front of it: another place, or an endless loop.
 */
export const realpathSync = nodeRealpathSync.native;

export async function samePath(a: string, b: string): Promise<boolean> {
  if (path.resolve(a) === path.resolve(b)) return true;
  const [realA, realB] = await Promise.all([realpathOrNull(a), realpathOrNull(b)]);
  return realA !== null && realA === realB;
}

async function realpathOrNull(input: string): Promise<string | null> {
  try {
    return await realpath(input);
  } catch {
    return null;
  }
}

/**
 * The manifest is often a symlink into a config repository. Work on the real file so includes
 * resolve next to it and edits don't replace the link with a copy.
 */
export function followLink(file: string): string {
  try {
    return realpathSync(file);
  } catch {
    return file;
  }
}
