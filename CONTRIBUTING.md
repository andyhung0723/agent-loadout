# Contributing

Issues and pull requests are welcome, in English or Traditional Chinese. For anything larger than a small fix, open an issue first so we can agree on the direction. Report security problems [privately](SECURITY.md).

## Report a problem

Include:

- The command you ran, what you expected and what happened
- The version: `git log -1 --format=%h` in the folder you cloned
- Your operating system, and the versions of Node and of Claude Code or Codex

Before you post, remove account names, company names and local paths, which `plan` and `status` print. Don't attach your manifest, `state.json`, or anything from the `backups` folder, because backups can contain secrets. A small made-up manifest that shows the problem is best.

## Set up

You need Node 24 or later and pnpm. Then run `pnpm install` and these checks, which CI repeats on macOS and Linux:

```bash
pnpm typecheck
pnpm test
pnpm smoke:pack
pnpm exec prettier --check .
```

CI also scans the whole git history for secrets with [gitleaks](https://github.com/gitleaks/gitleaks).

The tests use a temporary home folder and a fake keychain, so they never touch your accounts. Running `node bin/loadout.js` yourself does. Follow [Try it without touching your accounts](README.md#try-it-without-touching-your-accounts) in the README to try it safely.

[AGENTS.md](AGENTS.md) describes the architecture, the guarantees a change must keep and how to add another tool.

## Before you open a pull request

- If behavior changes, write a failing test first, using the `Sandbox` helper.
- Use made-up test data. No real tokens, accounts, company names or local paths.
- Only add fields to `--json` output. Other programs read it, so don't rename or remove any.
- Explain why if you add a dependency. There are only two.
- Update both READMEs if a command or a setting changes. `README.zh-TW.md` is the same text in Traditional Chinese, and a test checks that the commands match. If you can't write Chinese, say so in the pull request.
- Add a line to [CHANGELOG.md](CHANGELOG.md) if users will notice the change. Mark it **Action needed** if they have to do something.

By contributing, you agree that your work is released under the [MIT License](LICENSE).
