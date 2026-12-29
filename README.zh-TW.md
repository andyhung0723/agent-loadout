# Agent Loadout

[![CI](https://github.com/andyhung0723/agent-loadout/actions/workflows/ci.yml/badge.svg)](https://github.com/andyhung0723/agent-loadout/actions/workflows/ci.yml)

[English](README.md) | 繁體中文

用一份設定檔，決定每個 Claude Code 和 Codex 帳號要載入哪些 skill、agent、hook、MCP server 和外掛。

全部列在 `loadout.toml`，寫上各自要開在哪裡。`loadout plan` 先列出會改什麼，`loadout apply` 再把連結和設定調成一致。它只取代或移除自己管理的東西，大部分的改動都能逐筆復原。

```mermaid
flowchart LR
  manifest["loadout.toml<br/>什麼開在哪裡"] --> plan["loadout plan"] --> look(["你看會改什麼"]) --> apply["loadout apply"]
  apply --> claude["~/.claude"]
  apply --> work["~/.claude-work"]
  apply --> codex["~/.codex"]

  classDef stop fill:#ffe3dc,stroke:#c2412d,color:#5a1b10
  class look stop
```

## 想做什麼，跑哪個指令

| 你想要                                  | 執行                                                  |
| --------------------------------------- | ----------------------------------------------------- |
| 從現有的設定開始                        | `loadout import --write`，見[第一次使用](#第一次使用) |
| 看什麼開在哪個帳號                      | `loadout status`                                      |
| 在一個帳號關掉某個 skill                | `loadout toggle skill:code-review codex-work off`     |
| 留下用 `claude mcp add` 裝的 MCP server | `loadout capture mcp:github claude`                   |
| 復原上一次的改動                        | `loadout restore latest`                              |
| 讓整個團隊用同一套 skill 和 hook        | 共用的[專案 target](#專案)，跟著他們的 repo commit    |
| 不再管理某個東西，但留著它              | `loadout release skill:code-review`                   |

### 管理哪些東西

| 種類           | 在 Claude Code                                 | 在 Codex                           | 方式              |
| -------------- | ---------------------------------------------- | ---------------------------------- | ----------------- |
| `instructions` | `CLAUDE.md`                                    | `AGENTS.md`                        | 連結              |
| `skill`        | `skills/<name>`                                | `skills/<name>`                    | 連結              |
| `command`      | `commands/<name>.md`                           | 不支援                             | 連結              |
| `agent`        | `agents/<name>.md`                             | `agents/<name>.toml`               | 產生的檔案        |
| `hook`         | `settings.json` → `hooks.<Event>[]`            | `hooks.json` → `hooks.<Event>[]`   | 清單裡的一筆      |
| `mcp`          | `.claude.json` → `mcpServers.<name>`           | `config.toml` → `[mcp_servers.x]`  | 一個 key 或 table |
| `plugin`       | `settings.json` → `enabledPlugins.<id>`        | `config.toml` → `[plugins."id"]`   | 一個 key 或 table |
| `marketplace`  | `settings.json` → `extraKnownMarketplaces.<n>` | `config.toml` → `[marketplaces.x]` | 一個 key 或 table |

模型、佈景、權限這類一般設定不歸它管，由各個工具自己設。要支援別的 CLI，加一個 adapter 檔案就好，見 [Adding a tool](AGENTS.md#adding-a-tool)（英文）。

## 需要什麼

- Node 24 以上和 pnpm
- macOS 或 Linux。secret 存進 keychain 只有 macOS 能用，Linux 請用環境變數

平常是在 macOS 上使用，Linux 只跑過自動測試。

## 安裝

```bash
git clone https://github.com/andyhung0723/agent-loadout.git && cd agent-loadout
pnpm install
pnpm add -g "link:$PWD"
loadout help
```

`pnpm add -g` 會把 `loadout` 放進 PATH，指向這個資料夾。pnpm 沒有設定全域資料夾的話，用連結也可以：`ln -s "$PWD/bin/loadout.js" ~/.local/bin/loadout`。

> [!WARNING]
> 不要執行 `npm install agent-loadout` 或 `npx agent-loadout`。npm 上的同名套件是別人的，這個專案沒有放上 npm。

## 第一次使用

先讓 loadout 讀你現有的設定。一次跑一行，看過結果再跑下一行：

```bash
loadout import
loadout import --write
loadout plan
loadout apply
```

1. `import` 只是預覽，從所有 `~/.claude*` 和 `~/.codex*` 資料夾產生 manifest。
2. `import --write` 才會寫入 manifest，在 macOS 會把找到的 secret 存進 keychain。
3. `plan` 應該只列出 `adopt`，意思是只記錄，不改動。
4. 第一次 `apply` 只會記錄。之後改 manifest 或用 `toggle` 就好。

在 Linux，`import` 會把 secret 換成環境變數，並列出跑 `plan` 之前要 export 哪些。不管哪一種，commit manifest 之前都要自己看過，見 [`import` 找得到什麼](#import-找得到什麼)。

| 檔案           | 位置                                          | 怎麼改                             |
| -------------- | --------------------------------------------- | ---------------------------------- |
| Manifest       | `~/.config/agent-loadout/loadout.toml`        | `--manifest` 或 `LOADOUT_MANIFEST` |
| State          | `~/.local/state/agent-loadout/state.json`     | `--state` 或 `LOADOUT_STATE`       |
| 備份和 journal | `~/.local/state/agent-loadout/backups/<run>/` | 固定放在 state 檔旁邊              |

### 先試試看，不動到你的帳號

只換 `--manifest` 和 `--state` **不夠**：manifest 裡的 `~/.claude` 還是你真的帳號，keychain 也是真的那一個。要連 `HOME` 一起換。下面整段可以直接貼上：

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

`plan` 會顯示 `create skill:hello → claude`，`apply` 只會寫進 `$SANDBOX`。`LOADOUT_KEYCHAIN_FILE` 讓 secret 改存在那個 JSON 檔，不碰系統的 keychain。值在裡面是明碼，只能放假的。

## 更新與解除安裝

### 更新

在你 clone 的資料夾裡執行：

```bash
git pull && pnpm install
loadout plan
```

更新前先看[更新紀錄](CHANGELOG.md)（英文）裡標 **Action needed** 的項目。`main` 是最新的版本。想固定在某一版，就切到那個 tag，例如 `git checkout v0.6.0`。

### 解除安裝

1. **先決定現有的設定怎麼辦。** 什麼都不做的話，東西會照原樣留著繼續用，只要連結指到的資料夾還在。要拿掉 loadout 管理的東西，就刪掉 manifest 裡的資源、留下 `[targets.*]`，再跑 `loadout plan` 和 `loadout apply`。`import` 之前就有的項目也會一起拿掉，想留的先執行 `loadout release <resource>`。
2. **移除指令：** `pnpm remove -g agent-loadout`，或刪掉你自己建的連結。
3. **刪掉它的檔案：** `~/.config/agent-loadout` 和 `~/.local/state/agent-loadout`。第二個放的是備份，裡面可能有 secret。刪掉之後就不能復原了。
4. **清掉 keychain（macOS）：** 在「鑰匙圈存取」搜尋 `agent-loadout`，刪掉那些項目。你的工具各自存有一份值，不受影響。

最後刪掉你 clone 的資料夾。

## 使用

### 平常用的指令

| 指令                                         | 作用                                            |
| -------------------------------------------- | ----------------------------------------------- |
| `loadout status [--json]`                    | 用表格列出每個資源在每個帳號的狀態              |
| `loadout plan`                               | 列出 `apply` 會改什麼。有東西被擋下時結束碼是 2 |
| `loadout apply`                              | 讓每個 target 和 manifest 一致                  |
| `loadout toggle <resource> <target> on\|off` | 在一個 target 開或關一個資源，只套用這一個      |
| `loadout history`                            | 列出之前的執行紀錄，新的在前                    |
| `loadout restore <run>\|latest`              | 逐筆復原某一次執行                              |

```bash
loadout toggle code-review claude-work on
loadout toggle skill:code-review codex-work off --no-apply
loadout apply --only mcp:context7 --only 'hook:*@codex'
loadout restore latest --only mcp:context7@codex --dry-run
```

- **只做一部分：** `--no-apply` 只改 manifest。`--only` 只處理你指定的項目，見[下面](#用---only-只處理一部分)。
- **要重開 session：** skill、MCP server 和 hook 都在 session 開始時載入，改完要在那個帳號開新的 session。
- **`toggle` 只改一行：** 它改的是 manifest 裡的 `to`，註解會留著。例如 `["*"]` 會變成 `["*", "!codex-work"]`，再打開時就把例外拿掉。你改了但還沒套用的其他地方不受影響。
- **`--dry-run` 不會寫入：** 會寫入的指令都能用，只有 `agent extract` 和 `secret set` 例外。指令不認得的選項和多打的參數會直接報錯，什麼都不寫。

`status` 用的符號：

```text
✓ in place  + pending  ! conflict  ✗ unresolved  ○ observed  ◌ absent  ↥ inherited (shared layer)  · off  - unsupported
```

### 接手已經有的東西

| 指令                                                | 用途                                                                                                     |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `loadout status --unmanaged`                        | 連 manifest 沒寫到的也列出來                                                                             |
| `loadout adopt <path> --into <dir>`                 | 把帳號裡的 skill 資料夾或 Claude command 檔（不是連結的）搬到你指定的資料夾，連結回去並寫進 manifest     |
| `loadout capture <kind>:<name> <target>`            | 加入工具自己裝的 hook、MCP server、外掛或 marketplace，例如用 `claude mcp add` 或 `/plugin install` 裝的 |
| `loadout agent extract <name> --out <file> [--add]` | 從現有的 `.md` 或 `.toml` 產生一份共用的 agent 檔。加上 `--add` 會一起寫進 manifest                      |

- **`adopt`**：其他帳號有完全相同的副本時，會改成連到同一個資料夾，副本移到備份。內容不同就停下來。
- **`capture`**：跟 `import` 一樣把 secret 換成引用，然後只記錄這一筆。manifest 已經有相同的項目時，只加上 target。內容不同，或 keychain 裡同名的值不一樣，就停下來。
- **`agent extract`**：會告訴你共用的檔案在哪些帳號能產生一模一樣的結果，那些帳號直接接手，不重寫。

### 不再管理，或移除

| 指令                                                       | 結果                                            |
| ---------------------------------------------------------- | ----------------------------------------------- |
| `loadout toggle … off`                                     | **刪掉** loadout 放的東西                       |
| `loadout release <resource> [<target>…]`                   | **留著**，只是不再管理。沒指定 target 就是全部  |
| `loadout prune [--keep N] [--older-than DAYS] [--dry-run]` | 現在就清掉舊的備份，見[備份留多久](#備份留多久) |

### 用 `--only` 只處理一部分

`--only <resource>[@<target>]` 可以用在 `plan`、`apply` 和 `restore`，也可以重複加。資源寫成 `kind:name`、名稱、`kind:*` 或 `*`。名稱本身有 `@` 的，例如 `plugin:x@market`，照寫就好，target 接在最後一個 `@` 後面：`plugin:x@market@claude`。沒有對到任何東西會報錯，打錯字不會看起來像成功。

### 結束碼

| 代碼 | 意思                               |
| ---- | ---------------------------------- |
| `0`  | 完成                               |
| `1`  | 設定檔或 `state.json` 讀不了       |
| `2`  | 有東西被擋下、`unresolved` 或失敗  |
| `64` | 用法錯誤，包括 `--only` 沒對到東西 |
| `65` | Manifest 有錯                      |
| `75` | 另一個 loadout 指令正在寫入        |

## Manifest

```toml
[targets.claude-work]
tool = "claude"            # claude 或 codex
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
from = "toolkit"           # 或：path = "~/my-toolkit/skills/code-review"
to = ["*", "!codex-work"]

[[hook]]
name = "atuin"
events = ["PreToolUse", "PostToolUse"]
matcher = "Bash"
command = "~/.atuin/bin/atuin hook claude-code"
to = ["*"]
[hook.codex]               # 只在這個工具換掉這幾個欄位
matcher = "^Bash$"
command = "~/.atuin/bin/atuin hook codex"

[[mcp]]
name = "notes"
command = "~/.local/bin/notes-mcp"   # 或：url = "...", headers = { ... }
env = { NOTES_OFFLINE = "1" }
to = ["tag:work"]

[[plugin]]
name = "figma@claude-plugins-official"
enabled = true
to = ["tool:claude"]

[[marketplace]]            # Claude 的格式：source 是一個 table
name = "hub-claude"
key = "hub"                # 在設定檔裡的名稱，和 name 不同才要寫
source = { source = "github", repo = "org/hub" }
to = ["claude-work"]

[[marketplace]]            # Codex 的格式：source_type 和 source
name = "hub-codex"
key = "hub"
source_type = "git"        # git 或 local
source = "https://github.com/org/hub.git"
ref = "main"               # 選填，sparse_paths = ["…"] 也是
to = ["tool:codex"]
```

### 開在哪裡

| `to` 的寫法   | 選到                 |
| ------------- | -------------------- |
| `*`           | 每個帳號             |
| `<target>`    | 那個名稱的 target    |
| `tag:<tag>`   | 有那個 tag 的 target |
| `tool:<tool>` | 那個工具的每個帳號   |
| `!…`          | 排除                 |

`to = []` 會把項目留在 manifest，但每個地方都關掉。`path`、`dir`、`command` 開頭可以寫 `~/`。

### Skill、command、agent 和 instructions

這四種來自你自己的檔案。寫 `path`，或用 `from` 指定 `[sources]` 裡的資料夾，`instructions` 只能用 `path`：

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

一份 agent 檔會產生兩種格式。`name` 和 `description` 共用，其他最上層的欄位只給 Claude，`claude:` 和 `codex:` 裡的只給那個工具。內文在 Claude 是 prompt，在 Codex 是 `developer_instructions`：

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

### Marketplace

寫成哪個工具的格式，就只能用在那個工具，在另一個工具會顯示 `n/a`。

Codex 改了設定不會自己下載。marketplace 或外掛還沒抓下來時，`plan` 會列出要跑的指令：`codex plugin marketplace upgrade` 或 `codex plugin add <id>`。

### 只看不管

```toml
[[mcp]]
name = "node_repl"
command = "/Applications/ChatGPT.app/node_repl"
mode = "observe"           # 預設是 "manage"
to = ["tool:codex"]
```

loadout 不會寫入標成 `observe` 的項目，只在 `status` 顯示它在不在。app 自己安裝、自己更新的東西適合用這個，`import` 也會這樣標。把項目改成 `observe` 會停止管理，但什麼都不刪。

### 拆成好幾份

```toml
include = ["~/agent-config/work.toml", "./mcp.toml"]
```

- 被 include 的檔案可以放 target、source 和資源，全部當成同一份來讀。例如個人的放在自己的 repo，再 include 公司 repo 裡的那一份。
- 相對路徑從寫 `include` 的那個檔案算起。被 include 的檔案也可以再 include 別的。
- 名稱在所有檔案裡不能重複。`[shared]` 和 `[backups]` 只能放在主要的那一份。
- `toggle`、`release` 和 `restore` 改的是項目所在的檔案。`adopt` 和 `capture` 新增的項目會放進主要的那一份。

### 專案

target 也可以是一個 repo，不一定是帳號：

```toml
[targets.web]
tool = "claude"
dir = "~/code/web"
scope = "project"
visibility = "local"       # 預設，或 "shared"
profile = "claude-work"    # 只有 local 的 Claude 要寫：MCP server 記在哪個帳號的 .claude.json
```

| 種類                      | Claude，local                             | Claude，shared          | Codex，local     | Codex，shared                                               |
| ------------------------- | ----------------------------------------- | ----------------------- | ---------------- | ----------------------------------------------------------- |
| instructions              | `CLAUDE.local.md`                         | `CLAUDE.md`             | –                | `AGENTS.md`                                                 |
| skill                     | `.claude/skills/<name>`                   | 相同                    | `.agents/skills` | `.agents/skills`                                            |
| command                   | `.claude/commands/<name>.md`              | 相同                    | –                | –                                                           |
| agent                     | `.claude/agents/<name>.md`                | 相同                    | –                | –                                                           |
| hook、plugin、marketplace | `.claude/settings.local.json`             | `.claude/settings.json` | –                | `.codex/hooks.json`、`.codex/config.toml`，不含 marketplace |
| mcp                       | 帳號的 `.claude.json` → `projects[<dir>]` | `.mcp.json`             | –                | `.codex/config.toml`                                        |

- **local 只給你自己用。** 檔案是連結或產生的，並用 `.git/info/exclude` 讓 git 看不到。一般的 checkout、worktree、submodule 和子資料夾都可以。找不到 git 把那個檔案放在哪裡時，例如用 `git init --separate-git-dir` 建的 repo，那一項是 `unresolved`，不會寫入。規則是 loadout 加的，而且它藏的檔案在每個 checkout 都不在了，才會刪掉。
- **shared 給團隊用，會進 commit。** 檔案用複製的，因為連到你家目錄的連結，別人那裡會是斷的。隊友改過的副本是 conflict。裡面不能有 secret 的值：寫 `$${env:NAME}` 會輸出 `${NAME}`，由 Claude Code 自己填。複製的檔案要復原請用 git。
- **個人的東西不會不小心進到專案。** `*` 和 `tool:` 只選帳號。要選專案，得寫它的名稱或你給它的 tag。
- **Codex 要等你信任那個專案，才會載入 repo 裡的 `.codex/`。** 標 – 的格子沒有官方文件寫明的位置，所以不支援。

### 每個 Codex 帳號共用的 skill

Codex 除了帳號自己的 `skills` 資料夾，還會讀 `~/.agents/skills`，每個 Codex 帳號都一樣（用 codex-cli 0.167 確認過）。放在第二個資料夾的 skill，沒辦法只在一個帳號關掉。

`status` 會把這些 skill 標成 `↥ inherited`，`toggle … off` 會拒絕並說明原因。帳號自己又有一份的話，會提醒你重複載入。只有每個 Codex 帳號都要用的 skill 才放那裡。要換成別的資料夾：

```toml
[shared]
codex_skills = ["~/.agents/skills"]
```

## Secrets

`hook`、`mcp`、`plugin` 和 `marketplace` 的文字值可以引用 secret，manifest 裡就不用寫出來：

```toml
[[mcp]]
name = "context7"
command = "npx"
args = ["-y", "@upstash/context7-mcp", "--api-key", "${keychain:agent-loadout/context7}"]
to = ["*"]
```

| 引用                 | 值從哪裡來                              |
| -------------------- | --------------------------------------- |
| `${keychain:<name>}` | macOS 的 keychain                       |
| `${env:NAME}`        | 環境變數，要設在執行 loadout 的 shell   |
| `$${env:NAME}`       | 不會代入，直接寫出 `${env:NAME}` 這串字 |

- **`apply` 會把真正的值用明碼寫進工具自己的設定檔，** 因為 Claude Code 和 Codex 只從那裡讀。`state.json`，還有 `plan`、`status`、`apply` 的輸出都不會有這個值。
- 引用找不到值時，那一項是 `unresolved`，什麼都不寫。值換過之後，`plan` 會顯示 `replace`。
- 建議用 keychain。環境變數要在每個執行 `apply` 的 shell 裡 export，從面板或腳本執行時很容易漏掉。

### 新增 secret

```bash
pbpaste | loadout secret set context7
loadout secret check context7
```

`secret set` 會存起來，並印出要寫進 manifest 的引用 `${keychain:agent-loadout/context7}`。`secret check` 的結束碼，有這個 secret 是 0，沒有是 2，不會印出值。

名稱沒有 `/` 的，前面會自動加上 `agent-loadout/`。`secret set` 只從 pipe 讀，值不會留在 shell 的歷史紀錄或指令列。

### `import` 找得到什麼

`import` 和 `capture` 會在 MCP server、hook 和 marketplace 裡找 secret，換成引用。它同時看值和名稱：

- 任何地方的已知 token 格式，例如 `sk-…`、`ghp_…` 和 JWT
- 名稱像 `API_KEY` 的值、`--api-key` 這類選項後面的值、`Authorization` 標頭和網址裡的值
- 同一段文字裡有好幾個 secret，或 secret 和變數混在一起。其他文字不變

只是有可能是 secret 的值會保留，因為換掉可能弄壞設定。預覽會顯示成 `<hidden: 32 characters>`，`--write` 會列出要你檢查的項目。

**commit manifest 之前要自己看過。** 規則會有漏掉的時候。而且只有看得出是 secret 的那一項會被換掉：別的項目裡有同一個值時，那邊可能還是明碼。

| `--secrets`            | 引用                               | 加上 `--write` 時       |
| ---------------------- | ---------------------------------- | ----------------------- |
| `keychain`，macOS 預設 | `${keychain:agent-loadout/<name>}` | 把每個值存進 keychain   |
| `env`，Linux 預設      | `${env:LOADOUT_<NAME>}`            | 列出要 export 的變數    |
| `keep`                 | 無                                 | 把真正的值寫進 manifest |

`--secrets keep` 也會把真正的值印在畫面上，只用在別人看不到的 manifest。

## 安全

- **只改自己管理的東西。** 也就是它放的，和你讓它接手的，都記在 `state.json`。同一個位置上的其他東西算 conflict，原封不動。它管理的東西被你改過，也算 conflict。如果你也把它從 manifest 拿掉，loadout 就不再管它，東西留在原地。
- **改動的範圍很小。** 在 `config.toml` 只重寫自己的 table，其他地方的註解和排版都留著。JSON 檔會整份重寫，但只有自己的 key 會變。
- **寫入前再檢查一次。** Claude Code 隨時可能存 `.claude.json`。`plan` 看過的值如果在那之後變了，就跳過那個檔案，並說是哪個 key。
- **檔案只有你能讀。** 新的個人設定檔和 manifest 都是這樣。既有檔案的權限不變；要寫入 secret 的檔案別人也讀得到時，`plan` 會附上要跑的 `chmod` 指令。
- **連結不會把它帶出專案。** 專案裡的資料夾連到 git repo 外面，或專案的設定檔本身就是連結，都是 conflict。帳號的設定檔是連結時，例如連到 dotfiles，連結會留著，改的是它指到的檔案。那個檔案在 git repo 裡的話，不會寫入 secret。
- **一次只有一個指令寫入。** 第二個最多等 10 秒，之後以 75 結束，並說是誰佔著。
- **hook 由 Codex 自己問你。** loadout 不會把 hook 標成已信任。新的 hook 加在最後面，已經信任的位置不變。

別人的 manifest 要先看過再套用，裡面的 hook 和 MCP server 都是你的 agent 會執行的指令。安全問題怎麼回報、哪些算，看[安全政策](SECURITY.md)（英文）。

### 復原

`apply`、`toggle`、`release`、`capture` 和 `restore` 會記下每一筆改動。`restore <run>` 從最新的一筆開始復原，但只有值還是那次寫入的樣子才動。你之後改過的會列出來並留著。

- 復原 `toggle`、`release` 或 `capture`，也會一起復原它對 manifest 的修改，前提是你之後沒改過 manifest。用了 `--only` 就不動 manifest。
- 復原 `apply` 不會動 manifest，所以下一次 `apply` 會再做一次同樣的改動。
- `restore` 也可以復原，`adopt` 不行。

### 備份留多久

在最新的 `keep` 次以內，**或**比 `max_age_days` 新，就會留著。會寫入的指令做完後，會順便清掉更舊的，剛產生的那一次一定留著。

```toml
[backups]          # 這是預設值
keep = 20
max_age_days = 30
```

## Herdr 面板

[`herdr-loadout`](https://github.com/andyhung0723/herdr-mods/tree/main/herdr-loadout) 在 [Herdr](https://herdr.dev/) 裡顯示同一張表，點一下就能開關。不一定要裝，它用的是 `loadout status --json` 和 `toggle`。你自己的腳本也能讀同一份 JSON：欄位只會增加，不會改名或移除。

## 已知限制

- 備份和 journal 裡可能有 secret。它們放在只有你能讀的資料夾，並照上面的規則清理。
- 兩個帳號的設定檔經由連結是同一份檔案，而且兩邊都有設定時，兩邊都是 conflict。讓每個帳號用自己的檔案，或只在其中一邊放設定。
- 復原 TOML table 時會用 loadout 自己的格式寫回去，table 裡的註解只有完整的備份才有。
- Codex 要在那個帳號的 `config.toml` 的 `[features]` 裡寫 `hooks = true`，hook 才會執行。loadout 會提醒，但不會替你開啟。
- 在檔案最上層用點號寫的 TOML table，例如 `mcp_servers.x.command = …`，不會被修改。

接下來想做：只管理設定檔的一部分、`doctor` 指令、換一個名稱放上 npm。

## 開發

```bash
pnpm typecheck
pnpm test
pnpm smoke:pack
pnpm exec prettier --check .
```

`pnpm smoke:pack` 會打包後用 npm 安裝，在暫存的家目錄跑一輪。測試用的是暫存的家目錄和假的 keychain。你自己執行 `node bin/loadout.js` 就會動到真的帳號，除非照[先試試看，不動到你的帳號](#先試試看不動到你的帳號)換掉 `HOME`。

GitHub Actions 在每次 push 到 `main` 和每個 PR，都會在 macOS 和 Linux 上跑同樣的檢查，並用 gitleaks 掃描整段 git 歷史。

架構和改動時要守住的保證寫在 [AGENTS.md](AGENTS.md)。要回報問題或送修改，先看[貢獻說明](CONTRIBUTING.md)。安全問題請照[安全政策](SECURITY.md)私下回報。這三份都是英文。

## 授權

[MIT](LICENSE)
