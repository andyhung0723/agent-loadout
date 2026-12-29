import { lstatSync, readlinkSync, statSync, type Stats } from 'node:fs';
import path from 'node:path';
import { realFile, repositoryOf } from './git-exclude.ts';
import { collapseHome, realpathSync } from './paths.ts';

export function isLink(file: string): boolean {
  return statsOrNull(lstatSync, file)?.isSymbolicLink() ?? false;
}

/** Where a write to the path ends up. A link to nothing leads nowhere and stays as it is. */
export function leadsTo(file: string): string {
  return realOrNull(file) ?? realFile(file);
}

/** The first folder between the project and the file that is a link out of the project. */
export function linkLeaving(project: string, file: string): string | undefined {
  const names = path.relative(project, path.dirname(file)).split(path.sep).filter(Boolean);
  let folder = project;
  for (const name of names) {
    folder = path.join(folder, name);
    const stats = statsOrNull(lstatSync, folder);
    if (stats?.isSymbolicLink()) {
      if (staysInProject(project, folder)) continue;
      return `${describeLink(folder)}, which is not part of the project`;
    }
    if (!stats?.isDirectory()) return undefined;
  }
  return undefined;
}

export function linkToNoFile(file: string): string | undefined {
  if (!isLink(file) || statsOrNull(statSync, file)?.isFile()) return undefined;
  return `${describeLink(file)}, which is not a file`;
}

/** A link into a repository: what is written there is committed with it. */
export function isLinkIntoRepository(file: string): boolean {
  if (!isLink(file)) return false;
  try {
    return repositoryOf(path.dirname(realpathSync(file))) !== null;
  } catch {
    return true;
  }
}

export function describeLink(link: string): string {
  const destination = realOrNull(link) ?? path.resolve(path.dirname(link), readlinkSync(link));
  return `${collapseHome(link)} is a link to ${collapseHome(destination)}`;
}

/**
 * A project reaches as far as its repository, in any of its worktrees, since those share one
 * exclude file. Outside a repository it is just the folder.
 */
function staysInProject(project: string, link: string): boolean {
  try {
    const folder = realpathSync(link);
    const root = realpathSync(project);
    const repository = repositoryOf(root);
    if (!repository) return isInside(folder, root);
    const { gitFolder } = repository;
    return repositoryOf(folder)?.gitFolder === gitFolder && !isInside(folder, gitFolder);
  } catch {
    return false;
  }
}

export function isInside(file: string, folder: string): boolean {
  const relative = path.relative(folder, file);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** Links can also go in circles, which is an error of its own. */
function statsOrNull(read: typeof statSync | typeof lstatSync, file: string): Stats | null {
  try {
    return read(file);
  } catch {
    return null;
  }
}

function realOrNull(file: string): string | null {
  try {
    return realpathSync(file);
  } catch {
    return null;
  }
}
