import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { realpathSync } from './paths.ts';

/** The rule that keeps one file out of `git status`, and the exclude file it belongs in. */
export interface Exclusion {
  file: string;
  line: string;
}

/**
 * Finds the repository a file is in: `.git` on the file's folder or any parent, either a folder
 * or, in a worktree or submodule, a pointer to one. Null outside a repository.
 *
 * Throws when it can't tell which exclude file belongs to this checkout. Without a rule the file
 * could be committed, and a pointer that came with the folder must not choose where to write.
 */
export function exclusionFor(file: string): Exclusion | null {
  const target = realFile(file);
  const repository = repositoryOf(path.dirname(target));
  if (!repository) return null;
  const { root, gitFolder } = repository;
  return {
    file: path.join(infoFolder(gitFolder), 'exclude'),
    line: '/' + path.relative(root, target).split(path.sep).map(literalPattern).join('/'),
  };
}

/** The checkout a real folder is in, and the git folder it shares with its other worktrees. */
export function repositoryOf(folder: string): { root: string; gitFolder: string } | null {
  for (let root = folder; ; root = path.dirname(root)) {
    const gitFolder = gitFolderOf(root);
    if (gitFolder) return { root, gitFolder };
    if (root === path.dirname(root)) return null;
  }
}

/** Every file the rule hides: the same path in each checkout that shares the exclude file. */
export function hiddenFiles({ file, line }: Exclusion): string[] {
  const relative = line.slice(1).replace(/\\(.)/g, '$1');
  const gitFolder = realFolder(path.dirname(path.dirname(file)));
  return checkoutsOf(gitFolder).map((folder) => realFile(path.join(folder, relative)));
}

/** The path without links on the way; what is at the end, or missing, stays as it is. */
export function realFile(file: string): string {
  return path.join(realFolder(path.dirname(file)), path.basename(file));
}

function realFolder(folder: string): string {
  if (existsSync(folder) || folder === path.dirname(folder)) return realpathSync(folder);
  return path.join(realFolder(path.dirname(folder)), path.basename(folder));
}

function checkoutsOf(gitFolder: string): string[] {
  const beside = path.basename(gitFolder) === '.git' ? path.dirname(gitFolder) : undefined;
  const main = [beside, workTreeOf(gitFolder)].filter((folder) => folder !== undefined);
  const listings = path.join(gitFolder, 'worktrees');
  const linked = (existsSync(listings) ? readdirSync(listings) : [])
    .map((name) => path.join(listings, name))
    .filter((listing) => existsSync(path.join(listing, 'gitdir')))
    .map((listing) =>
      path.dirname(
        path.resolve(listing, readFileSync(path.join(listing, 'gitdir'), 'utf8').trim()),
      ),
    );
  return [...main, ...linked];
}

/** `core.worktree`, which git writes for a submodule: the folder it is checked out in. */
function workTreeOf(gitFolder: string): string | undefined {
  let section = '';
  let folder: string | undefined;
  for (const config of ['config', 'config.worktree'].map((name) => path.join(gitFolder, name))) {
    for (const line of existsSync(config) ? readFileSync(config, 'utf8').split('\n') : []) {
      const [, header, setting] = /^\s*(?:\[([^\]]*)\])?\s*(.*?)\s*$/.exec(line)!;
      section = header?.trim().toLowerCase() ?? section;
      const value = /^worktree\s*=\s*(?:"(.*?)"|(.*?))\s*(?:[#;].*)?$/i
        .exec(setting!)
        ?.slice(1)
        .join('');
      if (section === 'core' && value) folder = path.resolve(gitFolder, value);
    }
  }
  return folder;
}

function gitFolderOf(folder: string): string | null {
  const marker = path.join(folder, '.git');
  const stats = lstatSync(marker, { throwIfNoEntry: false });
  if (!stats) return null;
  if (stats.isDirectory()) return realpathSync(marker);
  if (stats.isSymbolicLink()) throw new Error(`${marker} is a link, not a repository of its own`);

  const pointer = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(marker, 'utf8'))?.[1];
  if (!pointer) throw new Error(`${marker} is not a git pointer`);
  if (!existsSync(path.resolve(folder, pointer))) {
    throw new Error(`${marker} points to ${pointer}, which does not exist`);
  }
  const gitFolder = realpathSync(path.resolve(folder, pointer));
  return existsSync(path.join(gitFolder, 'commondir'))
    ? mainRepositoryOf(gitFolder, marker)
    : separateRepositoryOf(gitFolder, marker);
}

/** A linked worktree: the main repository has to list it, and the listing has to lead back here. */
function mainRepositoryOf(gitFolder: string, marker: string): string {
  const read = (name: string) => readFileSync(path.join(gitFolder, name), 'utf8').trim();
  const main = path.resolve(gitFolder, read('commondir'));
  const isListed =
    isSamePlace(path.dirname(gitFolder), path.join(main, 'worktrees')) &&
    existsSync(path.join(gitFolder, 'gitdir')) &&
    isSamePlace(path.resolve(gitFolder, read('gitdir')), marker);
  if (!isListed) {
    throw new Error(`${marker} points to a repository that does not list this worktree`);
  }
  return realpathSync(main);
}

function separateRepositoryOf(gitFolder: string, marker: string): string {
  const folder = workTreeOf(gitFolder);
  if (!folder || !isSamePlace(folder, path.dirname(marker))) {
    throw new Error(`${marker} points to a repository that is not checked out here`);
  }
  return gitFolder;
}

function infoFolder(gitFolder: string): string {
  const folder = path.join(gitFolder, 'info');
  refuseLinks(path.join(folder, 'exclude'));
  return folder;
}

/** Following a link would copy the file it points to into the repository. */
export function refuseLinks(excludeFile: string): void {
  const link = [path.dirname(excludeFile), excludeFile].find((place) =>
    lstatSync(place, { throwIfNoEntry: false })?.isSymbolicLink(),
  );
  if (link) throw new Error(`${link} leads outside the repository`);
}

function isSamePlace(a: string, b: string): boolean {
  return existsSync(a) && existsSync(b) && realpathSync(a) === realpathSync(b);
}

function literalPattern(name: string): string {
  return name.replace(/[\\*?[]/g, '\\$&');
}
