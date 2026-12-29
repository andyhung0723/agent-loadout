# Agent Loadout

[![CI](https://github.com/andyhung0723/agent-loadout/actions/workflows/ci.yml/badge.svg)](https://github.com/andyhung0723/agent-loadout/actions/workflows/ci.yml)

English | [繁體中文](README.zh-TW.md)

Agent Loadout decides which skills, agents, hooks, MCP servers and plugins each of your Claude Code and Codex accounts loads.

List everything once in `loadout.toml` and say where each item goes. `loadout plan` shows what would change, and `loadout apply` makes the links and settings match. It replaces or removes only what it manages, and most changes can be undone one by one.

```mermaid
flowchart LR
  manifest["loadout.toml<br/>what goes where"] --> plan["loadout plan"] --> look(["You look at the changes"]) --> apply["loadout apply"]
  apply --> claude["~/.claude"]
  apply --> work["~/.claude-work"]
  apply --> codex["~/.codex"]

  classDef stop fill:#ffe3dc,stroke:#c2412d,color:#5a1b10
  class look stop
```

## What you want, and what to run

| You want to                                        | Run                                                             |
| -------------------------------------------------- | --------------------------------------------------------------- |
| Start with the setup you already have              | `loadout import --write`, see [First run](#first-run)           |
| See what is on in which account                    | `loadout status`                                                |
| Turn a skill off in one account                    | `loadout toggle skill:code-review codex-work off`               |
| Keep an MCP server you added with `claude mcp add` | `loadout capture mcp:github claude`                             |
| Undo the last change                               | `loadout restore latest`                                        |
| Give a whole team the same skills and hooks        | A shared [project target](#projects), committed with their repo |
| Stop managing something, but keep it               | `loadout release skill:code-review`                             |

### What it manages

| Kind           | In Claude Code                                 | In Codex                           | How                  |
| -------------- | ---------------------------------------------- | ---------------------------------- | -------------------- |
| `instructions` | `CLAUDE.md`                                    | `AGENTS.md`                        | Link                 |
| `skill`        | `skills/<name>`                                | `skills/<name>`                    | Link                 |
| `command`      | `commands/<name>.md`                           | Not supported                      | Link                 |
| `agent`        | `agents/<name>.md`                             | `agents/<name>.toml`               | Generated file       |
| `hook`         | `settings.json` → `hooks.<Event>[]`            | `hooks.json` → `hooks.<Event>[]`   | One item in the list |
| `mcp`          | `.claude.json` → `mcpServers.<name>`           | `config.toml` → `[mcp_servers.x]`  | One key or table     |
| `plugin`       | `settings.json` → `enabledPlugins.<id>`        | `config.toml` → `[plugins."id"]`   | One key or table     |
| `marketplace`  | `settings.json` → `extraKnownMarketplaces.<n>` | `config.toml` → `[marketplaces.x]` | One key or table     |

Model, theme, permissions and other general settings are left to each tool. Another CLI can be added as one adapter file, see [Adding a tool](AGENTS.md#adding-a-tool).

## Requirements

- Node 24 or later, and pnpm
- macOS or Linux. Keeping secrets in the keychain works only on macOS. On Linux, use environment variables

It is used day to day on macOS. On Linux only the automated tests run.

## Install

```bash
git clone https://github.com/andyhung0723/agent-loadout.git && cd agent-loadout
pnpm install
pnpm add -g "link:$PWD"
loadout help
```

`pnpm add -g` puts `loadout` on your PATH, pointing at this folder. If pnpm has no global folder set up, a link works too: `ln -s "$PWD/bin/loadout.js" ~/.local/bin/loadout`.

> [!WARNING]
> Don't run `npm install agent-loadout` or `npx agent-loadout`. The npm package with that name belongs to someone else. This project is not on npm.

## First run

Let loadout read the setup you already have. Run these one at a time and read what each one shows:

```bash
loadout import
loadout import --write
loadout plan
loadout apply
```

1. `import` previews a manifest made from every `~/.claude*` and `~/.codex*` folder.
2. `import --write` writes it, and on macOS stores the secrets it found in the keychain.
3. `plan` should list only `adopt`, which means record it and change nothing.
4. The first `apply` only records it. From here on, edit the manifest or use `toggle`.

On Linux, `import` turns secrets into environment variables and lists the ones to export before you run `plan`. Either way, read the manifest before you commit it, see [What `import` finds](#what-import-finds).

| File                | Where                                         | Change it with                     |
| ------------------- | --------------------------------------------- | ---------------------------------- |
| Manifest            | `~/.config/agent-loadout/loadout.toml`        | `--manifest` or `LOADOUT_MANIFEST` |
| State               | `~/.local/state/agent-loadout/state.json`     | `--state` or `LOADOUT_STATE`       |
| Backups and journal | `~/.local/state/agent-loadout/backups/<run>/` | Always next to the state file      |

### Try it without touching your accounts

Changing only `--manifest` and `--state` is **not enough**: `~/.claude` in the manifest is still your real account, and the keychain is still your real one. Replace `HOME` too. You can paste this whole block:

```bash
SANDBOX="$(mktemp -d)"
mkdir -p "$SANDBOX/.claude" "$SANDBOX/skills/hello"
echo '# hello' > "$SANDBOX/skills/hello/SKILL.md"
cat > "$SANDBOX/loadout.toml" <<'TOML'
[targets.claude]
tool = "claude"
dir = "~/.claude"

[[skill]]
name = "hello"
path = "~/skills/hello"
to = ["claude"]
TOML

sandbox() {
  HOME="$SANDBOX" LOADOUT_KEYCHAIN_FILE="$SANDBOX/keychain.json" loadout "$@" \
    --manifest "$SANDBOX/loadout.toml" --state "$SANDBOX/state/state.json"
}

sandbox plan
sandbox apply
```

`plan` shows `create skill:hello → claude`, and `apply` writes only inside `$SANDBOX`. `LOADOUT_KEYCHAIN_FILE` keeps secrets in that JSON file instead of the system keychain. They are plain text there, so use only made-up ones.

## Update and uninstall

### Update

In the folder you cloned:

```bash
git pull && pnpm install
loadout plan
```

Read the items marked **Action needed** in the [changelog](CHANGELOG.md) first. `main` is the newest version. To stay on a release, check out its tag, for example `git checkout v0.6.0`.

### Uninstall

1. **Decide what happens to your setup.** If you do nothing, everything stays and keeps working, as long as you keep the folders the links point to. To take out what loadout manages, delete the resources from the manifest, leave the `[targets.*]` parts, and run `loadout plan` and `loadout apply`. That includes items you already had before `import`. To keep one of them, run `loadout release <resource>` first.
2. **Remove the command:** `pnpm remove -g agent-loadout`, or delete the link you made.
3. **Delete its files:** `~/.config/agent-loadout` and `~/.local/state/agent-loadout`. The second one holds the backups, which can contain secrets. After that you can't restore anything.
4. **Clean up the keychain (macOS):** search for `agent-loadout` in Keychain Access and delete the entries. Your tools have their own copy of the values.

Then delete the folder you cloned.

## Use

### Everyday commands

| Command                                      | What it does                                                          |
| -------------------------------------------- | --------------------------------------------------------------------- |
| `loadout status [--json]`                    | Shows every resource and account in a table                           |
| `loadout plan`                               | Shows what `apply` would change. Exits with 2 if something is blocked |
| `loadout apply`                              | Makes every target match the manifest                                 |
| `loadout toggle <resource> <target> on\|off` | Turns one resource on or off for one target, and applies only that    |
| `loadout history`                            | Lists earlier runs, newest first                                      |
| `loadout restore <run>\|latest`              | Undoes a run, item by item                                            |

```bash
loadout toggle code-review claude-work on
loadout toggle skill:code-review codex-work off --no-apply
loadout apply --only mcp:context7 --only 'hook:*@codex'
loadout restore latest --only mcp:context7@codex --dry-run
```

- **Do part of the work:** `--no-apply` edits only the manifest. `--only` handles just the items you name, see [below](#work-on-part-of-it-with---only).
- **Restart the session:** skills, MCP servers and hooks load when a session starts, so open a new one in that account after a change.
- **`toggle` changes one line:** it edits `to` in the manifest and keeps your comments. For example, `["*"]` becomes `["*", "!codex-work"]`, and turning it on again removes the exception. Other edits you haven't applied stay pending.
- **`--dry-run` never writes:** every command that writes accepts it, except `agent extract` and `secret set`. An option the command doesn't know, or an extra argument, is an error and writes nothing.

`status` uses these symbols:

```text
✓ in place  + pending  ! conflict  ✗ unresolved  ○ observed  ◌ absent  ↥ inherited (shared layer)  · off  - unsupported
```

### Take over what is already there

| Command                                             | Use it for                                                                                                                         |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `loadout status --unmanaged`                        | Also list what the manifest doesn't cover                                                                                          |
| `loadout adopt <path> --into <dir>`                 | Move a real skill folder or Claude command file out of an account into your own folder, link it back and add it to the manifest    |
| `loadout capture <kind>:<name> <target>`            | Add a hook, MCP server, plugin or marketplace that a tool installed itself, for example with `claude mcp add` or `/plugin install` |
| `loadout agent extract <name> --out <file> [--add]` | Make one shared agent file from an existing `.md` or `.toml`. `--add` also adds it to the manifest                                 |

- **`adopt`** links other accounts to the same folder if their copy is identical, and moves that copy to the backups. If a copy is different, it stops.
- **`capture`** turns secrets into references like `import` does, then records only that item. If the manifest already has the same item, it just adds the target. If the content is different, or the keychain has another value under that name, it stops.
- **`agent extract`** tells you which accounts the shared file reproduces exactly. Those are taken over without being rewritten.

### Stop managing, or remove

| Command                                                    | What happens                                                                         |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `loadout toggle … off`                                     | **Deletes** what loadout put there                                                   |
| `loadout release <resource> [<target>…]`                   | **Keeps** it and stops managing it, on every target unless you name some             |
| `loadout prune [--keep N] [--older-than DAYS] [--dry-run]` | Deletes old backups now, see [How long backups are kept](#how-long-backups-are-kept) |

### Work on part of it with `--only`

`--only <resource>[@<target>]` works with `plan`, `apply` and `restore`, and you can repeat it. The resource is `kind:name`, a name, `kind:*` or `*`. Names that contain `@`, such as `plugin:x@market`, work as they are, and the target follows the last `@`: `plugin:x@market@claude`. If nothing matches, it is an error, so a typo can't look like success.

### Exit codes

| Code | Meaning                                                 |
| ---- | ------------------------------------------------------- |
| `0`  | Done                                                    |
| `1`  | A settings file or `state.json` can't be read           |
| `2`  | Something is blocked, unresolved or failed              |
| `64` | Wrong usage, including an `--only` that matches nothing |
| `65` | The manifest has an error                               |
| `75` | Another loadout command is writing                      |

## Manifest

```toml
[targets.claude-work]
tool = "claude"            # claude or codex
dir = "~/.claude-work"
tags = ["work"]

[targets.codex-work]
tool = "codex"
dir = "~/.codex-work"
tags = ["work"]

[sources]
toolkit = "~/my-toolkit/skills"

[[skill]]
name = "code-review"
from = "toolkit"           # or: path = "~/my-toolkit/skills/code-review"
to = ["*", "!codex-work"]

[[hook]]
name = "atuin"
events = ["PreToolUse", "PostToolUse"]
matcher = "Bash"
command = "~/.atuin/bin/atuin hook claude-code"
to = ["*"]
[hook.codex]               # replaces these fields for one tool
matcher = "^Bash$"
command = "~/.atuin/bin/atuin hook codex"

[[mcp]]
name = "notes"
command = "~/.local/bin/notes-mcp"   # or: url = "...", headers = { ... }
env = { NOTES_OFFLINE = "1" }
to = ["tag:work"]

[[plugin]]
name = "figma@claude-plugins-official"
enabled = true
to = ["tool:claude"]

[[marketplace]]            # Claude format: a source table
name = "hub-claude"
key = "hub"                # the name in the settings file, if it differs from name
source = { source = "github", repo = "org/hub" }
to = ["claude-work"]

[[marketplace]]            # Codex format: source_type and source
name = "hub-codex"
key = "hub"
source_type = "git"        # git or local
source = "https://github.com/org/hub.git"
ref = "main"               # optional, and so is sparse_paths = ["…"]
to = ["tool:codex"]
```

### Where an item goes

| In `to`       | Selects                    |
| ------------- | -------------------------- |
| `*`           | Every account              |
| `<target>`    | The target with that name  |
| `tag:<tag>`   | Targets with that tag      |
| `tool:<tool>` | Every account of that tool |
| `!…`          | Leaves these out           |

`to = []` keeps the item in the manifest and turns it off everywhere. `~/` works at the start of a `path`, `dir` or `command`.

### Skills, commands, agents and instructions

These four come from your own files. Give a `path`, or for all but `instructions` a `from` that names a folder in `[sources]`:

```toml
[[command]]
name = "standup"
path = "~/my-toolkit/commands/standup.md"
to = ["tool:claude"]

[[agent]]
name = "task-worker"
path = "~/my-toolkit/agents/task-worker.md"
to = ["*"]

[[instructions]]
name = "personal"
path = "~/my-toolkit/personal.md"
to = ["*"]
```

One agent file produces both formats. `name` and `description` are shared, other top-level keys go only to Claude, and the `claude:` and `codex:` parts go only to that tool. The text becomes the prompt in Claude and `developer_instructions` in Codex:

```markdown
---
name: task-worker
description: Carries out one clearly defined task.
claude:
  model: sonnet
codex:
  model_reasoning_effort: high
---

Do only the task you were given.
```

### Marketplaces

The format decides which tool a marketplace can go to. In the other tool, it shows as `n/a`.

Codex doesn't download anything when its settings change. If a marketplace or plugin still has to be fetched, `plan` shows the command to run: `codex plugin marketplace upgrade` or `codex plugin add <id>`.

### Watch without managing

```toml
[[mcp]]
name = "node_repl"
command = "/Applications/ChatGPT.app/node_repl"
mode = "observe"           # the default is "manage"
to = ["tool:codex"]
```

loadout never writes an `observe` item, and `status` shows whether it is there. Use it for what an app installs and updates itself. `import` marks what comes with an app this way. Changing an item to `observe` stops managing it and deletes nothing.

### Split the manifest

```toml
include = ["~/agent-config/work.toml", "./mcp.toml"]
```

- Included files can hold targets, sources and resources, and everything is read as one manifest. For example, keep your own part in a personal repo and include a work part from a company repo.
- Relative paths start from the file that has the `include`. Included files can include others.
- Names have to be unique across files. `[shared]` and `[backups]` are only allowed in the main file.
- `toggle`, `release` and `restore` edit the file an item is in. `adopt` and `capture` add new items to the main file.

### Projects

A target can also be a repo instead of an account:

```toml
[targets.web]
tool = "claude"
dir = "~/code/web"
scope = "project"
visibility = "local"       # the default, or "shared"
profile = "claude-work"    # local Claude only: the account whose .claude.json keeps the MCP servers
```

| Kind                      | Claude, local                                    | Claude, shared          | Codex, local     | Codex, shared                                              |
| ------------------------- | ------------------------------------------------ | ----------------------- | ---------------- | ---------------------------------------------------------- |
| instructions              | `CLAUDE.local.md`                                | `CLAUDE.md`             | –                | `AGENTS.md`                                                |
| skill                     | `.claude/skills/<name>`                          | Same                    | `.agents/skills` | `.agents/skills`                                           |
| command                   | `.claude/commands/<name>.md`                     | Same                    | –                | –                                                          |
| agent                     | `.claude/agents/<name>.md`                       | Same                    | –                | –                                                          |
| hook, plugin, marketplace | `.claude/settings.local.json`                    | `.claude/settings.json` | –                | `.codex/hooks.json`, `.codex/config.toml`, no marketplaces |
| mcp                       | The account's `.claude.json` → `projects[<dir>]` | `.mcp.json`             | –                | `.codex/config.toml`                                       |

- **Local is only for you.** Files are linked or generated, and hidden from git with `.git/info/exclude`. This works in a normal checkout, a worktree, a submodule or a subfolder. If loadout can't tell where git keeps that file, for example after `git init --separate-git-dir`, the item is `unresolved` and nothing is written. loadout removes a rule only if it added that rule itself and the file it hides is gone from every checkout.
- **Shared is for the team, and gets committed.** Files are copied, because a link into your home folder would be broken for everyone else. A copy that a teammate changed is a conflict. It can't contain the value of a secret: write `$${env:NAME}`, which comes out as `${NAME}` for Claude Code to fill in. To undo a copied file, use git.
- **A project never gets your personal items by accident.** `*` and `tool:` select only accounts. Name the project, or a tag you gave it.
- **Codex loads `.codex/` in a repo only after you trust the project.** Cells marked – have no documented place, so they are not supported.

### Skills every Codex account shares

Codex loads skills from the account's own `skills` folder, and also from `~/.agents/skills`, which every Codex account reads (checked with codex-cli 0.167). A skill in the second folder can't be turned off for one account.

`status` marks those skills with `↥ inherited`, and `toggle … off` refuses with an explanation. If an account also has its own copy, you get a warning that it loads twice. Put only skills that every Codex account should have there. To use other folders:

```toml
[shared]
codex_skills = ["~/.agents/skills"]
```

## Secrets

Text values of a `hook`, `mcp`, `plugin` or `marketplace` can refer to a secret, so the manifest itself doesn't have to contain it:

```toml
[[mcp]]
name = "context7"
command = "npx"
args = ["-y", "@upstash/context7-mcp", "--api-key", "${keychain:agent-loadout/context7}"]
to = ["*"]
```

| Reference            | Where the value comes from                                 |
| -------------------- | ---------------------------------------------------------- |
| `${keychain:<name>}` | The macOS keychain                                         |
| `${env:NAME}`        | An environment variable in the shell where you run loadout |
| `$${env:NAME}`       | Nowhere: this writes the text `${env:NAME}`                |

- **`apply` writes the real value as plain text into the tool's own settings file,** because that is where Claude Code and Codex read it. `state.json` and the output of `plan`, `status` and `apply` never contain it.
- If a reference has no value, the item is `unresolved` and nothing is written. When the value changes, `plan` shows `replace`.
- Prefer the keychain. An environment variable has to be exported in every shell that runs `apply`, which is easy to forget when a panel or script runs it.

### Add a secret

```bash
pbpaste | loadout secret set context7
loadout secret check context7
```

`secret set` stores the value and prints the reference to put in the manifest, `${keychain:agent-loadout/context7}`. `secret check` exits with 0 if the secret is there and 2 if not, and never prints the value.

A name without `/` gets `agent-loadout/` in front. `secret set` reads only from a pipe, so the value doesn't end up in your shell history or in a command line.

### What `import` finds

`import` and `capture` look for secrets in MCP servers, hooks and marketplaces, and replace them with references. They look at the value as well as its name:

- Known token formats anywhere, such as `sk-…`, `ghp_…` and JWTs
- Values under a name like `API_KEY`, after a flag like `--api-key`, in `Authorization` headers and in URLs
- Several secrets in one text, or a secret mixed with variables. The rest of the text stays the same

A value that only might be a secret is kept, because replacing it could break something. The preview shows it as `<hidden: 32 characters>`, and `--write` lists the items to check.

**Read the manifest before you commit it.** The rules can miss a secret. A secret is also replaced only in the item that shows it is one: if another item holds the same value, it can stay there as plain text.

| `--secrets`                      | Reference                          | With `--write`                         |
| -------------------------------- | ---------------------------------- | -------------------------------------- |
| `keychain`, the default on macOS | `${keychain:agent-loadout/<name>}` | Stores each value in the keychain      |
| `env`, the default on Linux      | `${env:LOADOUT_<NAME>}`            | Lists the variables to export          |
| `keep`                           | None                               | Writes the real values to the manifest |

`--secrets keep` also shows the real values on screen. Use it only for a manifest nobody else will see.

## Safety

- **It changes only what it manages.** That is what it put there and what you let it take over, recorded in `state.json`. Anything else in the same place is a conflict and stays as it is. If you edited something it manages, that is a conflict too. If you also removed it from the manifest, loadout forgets it and leaves it there.
- **Edits are small.** In `config.toml` it rewrites only its own tables, and your comments and formatting elsewhere stay. JSON files are written again as a whole, but only its own keys change.
- **It checks again before writing.** Claude Code can save `.claude.json` at any moment. If a value that `plan` looked at has changed since, loadout skips that file and names the key.
- **Files are private.** New personal settings files and manifests are readable only by you. Existing files keep their permissions. If one that would get a secret can be read by others, `plan` shows the `chmod` command to run.
- **Links can't lead it out of a project.** A folder link that leaves the project's git repo, or a project settings file that is itself a link, is a conflict. In an account, a settings file that is a link, for example to your dotfiles, stays a link, and loadout edits the file it leads to. If that file is in a git repo, no secret is written to it.
- **One command writes at a time.** A second one waits up to 10 seconds, then exits with 75 and says who holds the lock.
- **Codex asks about hooks itself.** loadout never marks a hook as trusted. It adds new hooks at the end, so the ones you already trusted keep their place.

Read someone else's manifest before you apply it. Its hooks and MCP servers are commands that your agents will run. Security problems and what counts as one are in the [security policy](SECURITY.md).

### Undo

`apply`, `toggle`, `release`, `capture` and `restore` record every change. `restore <run>` undoes them starting with the newest, but only where the value is still what that run wrote. Anything you changed later is reported and kept.

- Undoing a `toggle`, `release` or `capture` also undoes its edit of the manifest, if you haven't edited the manifest since. Using `--only` leaves the manifest alone.
- Undoing an `apply` doesn't touch the manifest, so the next `apply` makes the same changes again.
- A `restore` can be undone too. `adopt` can't.

### How long backups are kept

A run is kept if it is among the newest `keep`, **or** newer than `max_age_days`. Older ones are deleted after each command that writes, but never the one just made.

```toml
[backups]          # these are the defaults
keep = 20
max_age_days = 30
```

## Herdr panel

[`herdr-loadout`](https://github.com/andyhung0723/herdr-mods/tree/main/herdr-loadout) shows the same table in [Herdr](https://herdr.dev/), where you turn items on and off with a click. It is optional and uses `loadout status --json` and `toggle`. Your own scripts can read the same JSON: fields are added, but not renamed or removed.

## Known limits

- Backups and journals can contain secrets. They are in a folder only you can read, and are cleaned up as described above.
- If the settings files of two accounts lead to the same file through a link, and both get settings, both are a conflict. Give each account its own file, or put the settings in only one.
- Restoring a TOML table writes it in loadout's own format. Comments inside that table are only in the full backup.
- Codex runs hooks only if that account's `config.toml` has `hooks = true` under `[features]`. loadout warns you but doesn't turn it on.
- TOML tables written with dotted keys at the top of the file, such as `mcp_servers.x.command = …`, are not edited.

Planned next: parts of a settings file as a resource, a `doctor` command, and a package on npm under another name.

## Development

```bash
pnpm typecheck
pnpm test
pnpm smoke:pack
pnpm exec prettier --check .
```

`pnpm smoke:pack` packs it, installs the package with npm and runs it in a temporary home. The tests use a temporary home folder and a fake keychain. Running `node bin/loadout.js` yourself does touch your accounts, unless you replace `HOME` as shown in [Try it without touching your accounts](#try-it-without-touching-your-accounts).

GitHub Actions runs the same checks on macOS and Linux on every push to `main` and every PR, and scans the whole git history with gitleaks.

The architecture and the guarantees a change has to keep are in [AGENTS.md](AGENTS.md). To report a problem or send a change, see [Contributing](CONTRIBUTING.md). Report security problems privately, as described in the [security policy](SECURITY.md).

## License

[MIT](LICENSE)
