# Changelog

Changes you would notice when using loadout. Before 1.0, any release may change commands, settings or output. Anything you have to act on is marked **Action needed**.

## 0.6.0 - 2026-12-29

**Action needed** after updating from 0.5.0:

- **Read your manifest again if `import` or `capture` wrote it.** 0.5.0 left some secrets in it as plain text, sometimes inside the name of a hook. If you committed or shared one, replace that secret at the service it belongs to
- **Run `chmod 600` on that manifest and on settings files 0.5.0 created for you**, such as `settings.json`, `settings.local.json`, `.claude.json`, `config.toml` and `hooks.json`. Other users of the machine could read them, and updating doesn't change existing files
- **Check git if you use local project targets in a worktree, a submodule or a subfolder of a repo.** 0.5.0 did not hide your personal files from git there. Run `loadout plan`, then `loadout apply`, to hide them. A file you already committed stays in git until you run `git rm --cached <file>` and commit, and the old commits still contain it
- **Replace links that lead out of a project.** If `.claude`, a folder in it or `.agents` in a project is a link to somewhere outside its git repo, or a project settings file is itself a link, `plan` now shows `conflict` and exits with 2. 0.5.0 wrote to the other place, or replaced the link with a file. Use a real folder or file. To have `apply` clean up what 0.5.0 wrote outside, first remove those resources from the manifest
- **Check scripts that call loadout.** An extra argument, or an option the command doesn't use, is now an error (exit 64). Both used to be ignored

Fixed:

- `apply --dry-run`, `toggle --dry-run` and `import --write --dry-run` only show what would happen. 0.5.0 ignored the option and made the changes
- `import` and `capture` now replace secrets that are mixed with variables, next to another secret in the same URL, percent-encoded, in URL credentials, in header arguments or in shell commands. `--secrets keep` still replaces and hides nothing
- Values that only might be secrets are hidden in previews. `import --write` keeps them and lists the ones to check
- An error about a broken settings file, manifest or `state.json` is one line with the file and, if known, the place. It used to include the broken line, which can hold a secret. Nothing is written when that happens: `toggle` and `capture` leave the manifest alone, `restore` puts nothing back, and `restore` and `prune` stop at a broken manifest (exit 65)
- A settings file in a profile folder that is a link, for example to your dotfiles, stays a link. loadout edits the file it leads to. If that file is in a git repo, the value of a reference is not written there and `plan` shows it as unresolved. If two profiles lead to the same file and both get settings, `plan` shows `conflict` for both
- Turning off a skill, command or agent in one profile no longer deletes it when another profile that still uses it has the same folder through a link
- The backups folder is readable only by you, also when `adopt` creates it. The next command that writes fixes an existing one
- Personal files in a project stay out of git in worktrees, submodules and subfolders too. If loadout can't set that up, it doesn't write the files
- New personal settings files and manifests are readable only by you. `plan` warns when the value of a `${env:…}` or `${keychain:…}` reference would go into an existing file that others can read, and shows the `chmod` command to fix it. `apply` repeats the warning but still writes
- The value of a reference is never written to a settings file that a shared project target commits, even when it comes from another target. `plan` shows it as unresolved. A secret typed into the manifest as plain text is not stopped
- `loadout <command> --help` shows the help instead of running the command
- `--only` accepts names that contain `@`, such as `plugin:name@marketplace`. If a selector matches both a full name and a name on one target, it selects both

New:

- The README is in English, with a [Traditional Chinese version](README.zh-TW.md). It now also covers uninstalling, and its `${keychain:…}` example uses the name `secret set` really stores

Known limits:

- `import` and `capture` replace a secret only in the setting that shows it is one. If another setting holds the same value, it can stay there as plain text. Read the manifest before you commit it

## 0.5.0 - 2026-11-19

The first tagged version. What each version added:

- 0.5: `include` in the manifest, project targets, one adapter file per tool, a package that npm can install, Codex marketplaces, `capture` and `secret`
- 0.4: skills all Codex profiles share, safer writes when another program changes the file, journal with `history` and `restore`, `release`, `prune` and `--only`
- 0.3: secret references, observe mode, `toggle`, the Herdr panel, a lock for writers, `adopt` and `agent extract`
- 0.2: commands, agents, hooks, MCP servers, plugins and marketplaces
- 0.1: skills and instructions, with `import`, `plan`, `apply` and `status`
