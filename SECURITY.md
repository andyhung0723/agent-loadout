# Security policy

## Supported versions

Fixes go to `main` and the next release. Older releases are not patched.

## Report a problem

Report it privately: open the repo's [Security tab](https://github.com/andyhung0723/agent-loadout/security) and choose **Report a vulnerability**. Please don't open a public issue. English and Traditional Chinese are both fine.

Say which commit you used, how to reproduce it and what an attacker gains. Use made-up values, never a real token, and leave out account names and private paths. One person maintains this project, so there is no guaranteed response time.

## What counts

loadout edits the settings of your coding agents and handles their secrets, so these are security problems:

- A resolved secret shows up in `state.json` or in the text or `--json` output of `plan`, `status`, `apply` or `restore`
- `import` or `capture` replaces a secret in a setting with a reference, but still prints it or writes it to the manifest for that same setting
- An error message quotes a settings file, the manifest or `state.json`
- `plan`, `status` or a `--dry-run` changes a file or the keychain
- loadout overwrites or deletes something it doesn't manage, without being asked to
- Settings meant only for you, in a local project target, become visible to git
- A link inside a project makes loadout write outside that project
- Other users of the machine can read a journal, a backup of a settings file, or a personal settings file or manifest that loadout created

## Known limits

These are documented and not treated as vulnerabilities. Better ideas are welcome as normal issues:

- **A manifest is trusted like code.** Its hooks and MCP servers are commands your agents will run. Read someone else's manifest before you apply it
- Claude Code and Codex read secrets from their own settings files, so `apply` writes the resolved values there as plain text
- Backups and journals can contain resolved secrets, and stay until they are cleaned up
- Only `${env:…}` and `${keychain:…}` references are protected. A secret typed into the manifest as plain text is treated like any other text, and can end up in a project file your team commits
- loadout doesn't change the permissions of files that already exist. `plan` warns when it would write the value of a reference to a file others can read, but `apply` still writes it. No warning doesn't mean the file is private
- `import` and `capture` find secrets by rules and can miss some, including a secret they did replace in another setting. Read the manifest yourself before you commit it. A form they miss is a normal issue, reported with a made-up value
- **Links in a profile folder are followed.** If `settings.json` or `config.toml` there is a link, loadout edits the file it leads to. When that file is in a git repo, loadout won't write the value of a reference to it, even if git ignores the file, but leaves one that is already there. If the whole profile folder is a link, loadout doesn't check where it leads
- loadout checks links before it writes. It can't stop another program from swapping one in between
- Git's `info/exclude` can't hide a file that is already tracked

See [安全模型](README.md#️-安全模型-safety-model) and [已知限制](README.md#️-已知限制-known-limits) in the README for the details.
