# AGENTS.md

Guide for coding agents working on **agent-loadout**: a declarative reconciler that decides what
each Claude Code / Codex profile (`~/.claude`, `~/.codex`, …) loads. `README.md` is the user
guide, with the same content in Traditional Chinese in `README.zh-TW.md`; this file is about
changing the code without breaking its guarantees.

## Commands

```bash
pnpm test         # node --test, every test file in test/
pnpm typecheck    # tsc (no emit)
pnpm format       # prettier --write .
pnpm smoke:pack   # pack, npm-install the tarball, run it against a scratch HOME
node bin/loadout.js <command>   # run the source; acts on the real profiles unless HOME is replaced
```

`--manifest` and `--state` alone are not a sandbox: `~` in the manifest is still the real home and
the keychain is still the login keychain. Replace both, as "Try it without touching your accounts"
in the README does:

```bash
HOME="$SANDBOX" LOADOUT_KEYCHAIN_FILE="$SANDBOX/keychain.json" node bin/loadout.js <command> \
  --manifest "$SANDBOX/loadout.toml" --state "$SANDBOX/state/state.json"
```

CI (`.github/workflows/ci.yml`) runs typecheck, tests, `smoke:pack` and `prettier --check` on
macOS and Linux, and gitleaks over the whole history.

## Runtime

- Node >= 24 runs the TypeScript directly (type stripping). Only **erasable syntax**: no enums,
  no parameter properties, no namespaces. Imports use the `.ts` extension.
- There is no build for development. `pnpm build` (run by `prepack`) compiles `src/` to `dist/`
  with `.ts` imports rewritten to `.js`, only because Node won't strip types under
  `node_modules`. `bin/loadout.js` picks `dist/` only when it lives under `node_modules`.
  Keep imports static and relative so the rewrite covers them; `pnpm smoke:pack` checks the
  packed tarball end to end.
- Dependencies are deliberate and few: `smol-toml`, `yaml`. Adding one needs a reason.

## Architecture

```
manifest.ts ─▶ units.ts ─▶ planner.ts ─▶ apply.ts
 (resources)   (resource × target      (inspect each unit,     (drivers mutate, documents
                → units with a driver)  decide an action)       flush, ownership recorded)
```

| Module                                  | Responsibility                                                            |
| --------------------------------------- | ------------------------------------------------------------------------- |
| `manifest.ts`                           | Parse + validate `loadout.toml` into `Target[]` and `Resource[]`          |
| `selector.ts`                           | `*`, name, `tag:`, `tool:`, `!exclude` → targets                          |
| `units.ts`                              | Translate a resource for one target into units (locator + value)          |
| `drivers.ts`                            | `link`, `copy`, `file`, `json-key`, `json-item`, `toml-table`, `line`     |
| `tools/<tool>.ts`                       | Tool adapter: layout, value placement, agent format, import, warnings     |
| `tools/index.ts` / `layout.ts`          | Adapter registry, `supports`, `layoutOf` / the generic `Layout` shape     |
| `import-common.ts`                      | Import helpers the adapters share (hooks, MCP servers, JSON/TOML reads)   |
| `parse-file.ts`                         | Parse a JSON/TOML file; errors name the file and place, never quote it    |
| `documents.ts`                          | Cached JSON/TOML documents, optimistic flush, backups, atomic writes      |
| `toml-text.ts`                          | Block-level TOML surgery that keeps the rest of the file byte-identical   |
| `planner.ts` / `apply.ts`               | Actions (`create`, `replace`, `adopt`, `remove`, `forget`, …) and effects |
| `state.ts`                              | Ownership records (state v3) and migrations                               |
| `secrets.ts`                            | `${env:…}` / `${keychain:…}` resolution; keychain store                   |
| `secret-scan.ts` / `secret-import.ts`   | Detect secrets by value/context; turn them into references on import      |
| `shell-words.ts`                        | Where a value in a command line ends, given quotes and escapes            |
| `importer.ts` / `unmanaged.ts`          | Derive a manifest from targets / list what the manifest doesn't cover     |
| `toggle.ts` / `adopt.ts` / `agent-*.ts` | Manifest-editing commands                                                 |
| `capture.ts`                            | Turn a tool-installed hook/MCP/plugin/marketplace into a manifest entry   |
| `release.ts`                            | Drop targets from `to` + forget ownership, never touching disk            |
| `lock.ts`                               | Inter-process lock for every command that writes                          |
| `journal.ts` / `restore.ts`             | Per-run before/after journal; undo a run entry by entry                   |
| `manifest-edit.ts`                      | Edit a resource's `to` in the file defining it; reparse root + includes   |
| `only.ts`                               | `--only` selectors shared by `plan`, `apply` and `restore`                |
| `retention.ts`                          | Prune old runs: outside newest `keep` and older than `max_age_days`       |
| `git-exclude.ts`                        | Find the `info/exclude` and pattern for a file in any kind of checkout    |
| `exclude-rules.ts`                      | When a recorded exclude line stays, is left to the user, or goes          |
| `links.ts`                              | Where links lead, and whether that is still inside the project            |
| `command-options.ts`                    | Which options and how many arguments each command accepts                 |
| `cli.ts` / `render.ts`                  | Argument handling, text and `--json` output                               |

Every driver also implements `capture` (the value a unit occupies) and `revert` (turn a captured
`from` into `to`); `apply` journals `capture` before/after each change and `restore.ts` replays
the journal backwards through `revert`.

Adding a resource kind = parse it in `manifest.ts`, map it to units in `units.ts` (value kinds:
`place` in each adapter), and import it in the adapters' `importSettings`. Adding a driver =
implement the `Driver` interface and register it in `DRIVERS`; the planner needs no change.

### Adding a tool

Everything tool-specific lives in `src/tools/<tool>.ts`, behind `ToolAdapter`
(`src/tools/types.ts`):

1. Add the name to `TOOLS` in `manifest.ts` (profile folders `~/.<tool>` and `~/.<tool>-<x>` are
   then detected by `import`, and `[<kind>.<tool>]` overrides parse).
2. Write the adapter: `layout` (profile, local and shared project paths; leave out what the tool
   doesn't document), `holds` / `place` for hook, MCP, plugin and marketplace values,
   `agent.render` / `agent.parse`, `importSettings`, and optionally `warnings`,
   `detectProfile`, `sharesSkillsAcrossProfiles`.
3. Register it in `ADAPTERS` (`src/tools/index.ts`); `Record<Tool, ToolAdapter>` makes a missing
   one a type error.

`test/adapters.test.ts` fails if any module outside `src/tools/` names a tool, so new
tool-specific logic can't creep back into the core.

## Invariants (breaking one is a bug, not a style issue)

1. **Ownership.** Only units recorded in state are replaced or removed. A unit is removed only
   when what's on disk still matches the recorded fingerprint; otherwise it's `forget` or
   `conflict`. Never delete or overwrite something loadout didn't put there.
2. **No secrets at rest outside target configs and the backups folder.** State stores SHA-256
   fingerprints for value drivers; plan/status/apply/restore output (text and JSON) never
   contains resolved values, and values `import` / `capture` only suspect are hidden on screen
   (`hideSuspected`). Errors never quote a file (`FileError`, printed as one line). Names derived
   from a value (hook names, keychain names) never carry it.
   New files that can hold a secret are created 0600, their temp files too. Journals
   (`backups/<run>/journal.json`, 0600) hold snapshots, so snapshots must never be attached to
   printed results.
3. **Surgical edits.** JSON changes only owned keys/items; TOML is edited per table block;
   manifest edits (`toggle`, `release`, `adopt`, `capture`, `agent extract --add`) rewrite one entry or
   append one, in the file that defines it (`manifest.origins`; go through `manifest-edit.ts`)
   and validate the whole manifest including its `include`s before writing.
   Comments and formatting elsewhere must survive (tests assert byte equality).
4. **Optimistic writes + backups.** Re-read a file before writing. If it changed since it was read,
   rebase only when every pointer the plan read or edited is unchanged (replay the edits onto the
   new content); otherwise abort that file. Back up anything overwritten. Preserve file modes.
5. **Codex hook trust is index-keyed.** New hook groups are appended; changed ones are replaced in
   place. Never reorder hook arrays, never write `[hooks.state]`.
6. **Writers hold the lock** (via `locked()` in `cli.ts`, which also prunes old runs before
   releasing it). `apply`, `toggle`, `release`, `restore`, `prune`, `adopt`, `capture`, `import --write`,
   `agent extract --add` run inside `withLock`. Read-only commands (`status`, `plan`) must not take it.
7. **Observe mode never writes**, and switching to it releases ownership without deleting.
8. **Shared layers are facts, not targets.** Codex loads `~/.agents/skills` for every profile;
   `status` reports such skills as `inherited` and `toggle` refuses per-profile "off" for them.
   Never present an inherited cell as "off".
9. **Project targets never leak.** `*` / `tool:` select profiles only. Local project targets
   write only files kept out of git (added to the repository's `info/exclude` as owned `line`
   units, found by `git-exclude.ts`; a `.git` pointer the repository does not confirm blocks the
   unit). Worktrees and hooks share lines, so a line has one record and no owner: it goes only
   when loadout wrote it (`added`) and none of the files it hides is left in any checkout
   (`exclude-rules.ts`). Rules are written before the files they hide and removed after them, in
   `apply` and `restore`.
   Shared targets copy instead of linking and refuse resolved secrets (`committed` units), also
   when the secret comes from a profile that writes the same file.
   Links in a project may not lead out of its repository, and its settings files can't be links:
   such a unit gets an `obstacle` and is a conflict (`obstacleAt`; `restore` and `adopt` check it
   too). Links in a profile are the user's own: `documents.ts` edits the file they lead to, and a
   resolved secret is `withheld` when that file is in a repository. Two targets whose links end in
   one settings file are a conflict too, and nothing another target still has there is removed
   (`twinOf`).
   Paths come from `layoutOf`; a kind with no documented path is unsupported, never guessed.

## Conventions

- Readable code over comments; comment only non-obvious reasons (see `lock.ts`, `unmanaged.ts`).
- Every behavior change comes with a test in `test/` using the `Sandbox` helper (temp HOME with
  `.claude`, `.claude-work`, `.codex` targets). Never touch the real `~/.claude*` / `~/.codex*`
  from tests; CLI tests run the binary with `HOME` set to the sandbox, and with
  `LOADOUT_KEYCHAIN_FILE` (a JSON file standing in for the login keychain) when they store secrets.
- `import` and `capture` default to the keychain on macOS and to `env` on Linux. Tests that need one
  of them pass `--secrets`, or they fail on the other platform.
- Change both READMEs together. `test/readme.test.ts` fails when their code blocks or sections differ.
- User-visible changes get a line in `CHANGELOG.md`, marked **Action needed** when users must act.
- A new command or flag needs an entry in `COMMANDS` (`command-options.ts`): options a command does
  not list are refused, so a misplaced `--dry-run` can never be ignored.
- Exit codes: 0 ok, 1 a file that can't be read, 2 blocked (conflict/unresolved), 64 usage, 65 manifest error, 75 locked.
- `--json` output is consumed by the herdr mod (`herdr-mods/herdr-loadout`); treat its shape
  as an interface: add fields, don't rename or remove them.
