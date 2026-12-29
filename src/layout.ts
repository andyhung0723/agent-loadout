/**
 * Where the link-like kinds go for one target, plus how its files may be written. Each tool
 * adapter (src/tools/*) builds one for profile folders and for local/shared repositories. A
 * missing path means the target can't hold that kind: undocumented locations are left out
 * rather than guessed.
 */
export interface Layout {
  instructions?: string;
  skills?: string;
  commands?: string;
  agents?: string;
  /** Skills, commands and instructions are copied rather than linked (committed files). */
  copy: boolean;
  /** Files loadout puts in this repository are personal and must stay out of `git status`. */
  untracked?: boolean;
  /** Files are committed to a repository: values may not embed resolved secrets. */
  committed: boolean;
}
