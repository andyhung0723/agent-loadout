# Changelog

Changes you would notice when using loadout. Before 1.0, any release may change commands, settings or output. Anything you have to act on is marked **Action needed**.

## Unreleased

**Action needed** after updating from 0.5.0:

- **Read your manifest again if `import` or `capture` wrote it.** 0.5.0 left some secrets in it as plain text, sometimes inside the name of a hook. If you committed or shared one, replace that secret at the service it belongs to
- **Run `chmod 600` on that manifest and on settings files 0.5.0 created for you**, such as `settings.json`, `settings.local.json`, `.claude.json`, `config.toml` and `hooks.json`. Other users of the machine could read them, and updating doesn't change existing files
- **Check git if you use local project targets in a worktree, a submodule or a subfolder of a repo.** 0.5.0 did not hide your personal files from git there. Run `loadout plan`, then `loadout apply`, to hide them. A file you already committed stays in git until you run `git rm --cached <file>` and commit, and the old commits still contain it
- **Check scripts that call loadout.** An extra argument, or an option the command doesn't use, is now an error (exit 64). Both used to be ignored

Fixed:

- `apply --dry-run`, `toggle --dry-run` and `import --write --dry-run` only show what would happen. 0.5.0 ignored the option and made the changes
- `import` and `capture` now replace secrets that are mixed with variables, next to another secret in the same URL, percent-encoded, in URL credentials, in header arguments or in shell commands. `--secrets keep` still replaces and hides nothing
- Values that only might be secrets are hidden in previews. `import --write` keeps them and lists the ones to check
- Personal files in a project stay out of git in worktrees, submodules and subfolders too. If loadout can't set that up, it doesn't write the files
- New personal settings files and manifests are readable only by you. `plan` warns when the value of a `${env:…}` or `${keychain:…}` reference would go into an existing file that others can read, and shows the `chmod` command to fix it. `apply` repeats the warning but still writes
- The value of a reference is never written to a settings file that a shared project target commits, even when it comes from another target. `plan` shows it as unresolved. A secret typed into the manifest as plain text is not stopped
- `loadout <command> --help` shows the help instead of running the command
- `--only` accepts names that contain `@`, such as `plugin:name@marketplace`. If a selector matches both a full name and a name on one target, it selects both

## 0.5.0 - 2026-11-19

The first tagged version. The [roadmap](README.md#️-roadmap) lists what each earlier version added.
