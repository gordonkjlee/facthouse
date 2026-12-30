# Facthouse

<img src="brand/mark.png" width="128" align="right" alt="Facthouse">

Facthouse is a local memory engine for AI tools. Most “memory” products index chat logs. Facthouse takes agent activity - messages, tool use, and other MCP traffic - and applies neuroscience-inspired consolidation so it moves through **Data** (what happened in the session) → **Information** (extracted facts) → **Knowledge** (integrated beliefs on an entity graph). During this process, Facthouse links entities, drops duplicates, reconciles conflicts, and supersedes what is out of date. Vector embeddings add optional semantic search on top of that graph. The store is a SQLite file on your disk.

[![npm](https://img.shields.io/npm/v/@facthouse/mcp.svg)](https://www.npmjs.com/package/@facthouse/mcp)
[![CI](https://github.com/gordonkjlee/facthouse/actions/workflows/ci.yml/badge.svg)](https://github.com/gordonkjlee/facthouse/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/github/license/gordonkjlee/facthouse)](LICENSE)

<a id="quick-start"></a>

## Quick Start

Needs Node 22.16 or 24+. Your AI client starts the server itself — init prints what to add. After the global install below, every tool runs the Facthouse you installed, so one `npm install -g` updates them all (without a global install, a client starts it with `npx -y @facthouse/mcp`). In a terminal, install the `facthouse` command and run init:

<!-- x-release-please-start-version -->
```bash
npm install -g @facthouse/mcp@0.62.2
facthouse init
```
<!-- x-release-please-end -->

If npm install -g fails because a command named mcp already exists, remove that leftover command and retry.

`facthouse init --web` is the same setup as a browser form — it prints a 127.0.0.1 URL and does not open a browser.

Press Enter to accept each default (copy = Claude Code, Cursor or Grok Build session logs on disk; type record if the assistant should save facts). If you picked copy, init asks whether to copy existing logs, then whether to extract and integrate. As soon as the store is written, init prints a command that adds the server to Claude Code once for all your projects, and an MCP snippet for other clients — run the command, or add the snippet to the client's MCP config, while copy/extract run. Restart the client when init finishes.

In the client, state something durable in ordinary conversation — there is no remember command.

Ask it back in the next session, or `facthouse search`. That is the store.

Copy from Claude Code, Cursor or Grok Build logs, or record from any MCP client: [How conversations get in](#how-conversations-get-in). Replay: [facthouse.dev/demo.html](https://facthouse.dev/demo.html). CLI: [below](#cli). New to this? [First run, step by step](#first-run-step-by-step).

## First run, step by step

The same two commands, with what to expect at each step. The examples use the default store, `~/.facthouse`; if you typed another data directory, use that path after `--data`.

**1. Open a terminal.** Any terminal, in any folder. On Windows, Git Bash or PowerShell both work. Check Node first; it needs 22.16 or 24+:

```bash
node --version
```

**2. Install and run init** (the two Quick Start lines). Init asks one question at a time and shows the default in `[brackets]`; Enter accepts it. For a Claude Code user, the common answers are:

| Init asks | What it means | Common answer |
|---|---|---|
| Data directory | Where this store lives | Enter (`~/.facthouse`) |
| How do conversations get in? | Copy your session logs, or let the assistant save facts as you talk | Enter (copy) |
| Which client writes those logs? | Claude Code, Cursor or Grok Build | Enter (Claude Code) |
| Where those logs live | The client's home folder, such as `C:\Users\alex\.claude` or `~/.claude` | Enter, if the default is right; to type one, use forward slashes (`C:/Users/alex/.claude`) |
| Copy all of them, including projects you start later? | Every project in that home, now and later; `pick` chooses projects | Y |
| More settings? | Semantic search, models, optional local extract | Enter (N). Models and local extract can be changed later with `facthouse settings --data ~/.facthouse`; semantic search is `embedding.provider` in the store's `config.json` |
| Copy existing logs now? | Read your past conversations into the store | Y |
| Turn N copied line(s) into knowledge now? | Read them with a model and save the facts | `all` (the default) for everything. `7d` / `30d` keep only recent history: older lines are skipped — kept in the store, not read; `facthouse prune --skipped` shows them and `facthouse prune --skipped --apply` deletes them. `N` decides later. A choice of 500 or more lines asks you to type it again |

Automated runs (`claude -p`, Agent SDK, GitHub action) are left out: their prompts were written by a program, not by you.

Turning lines into knowledge makes model calls, so it costs usage and takes a while; how long depends on how much history you choose. The screen shows each step, a clock and the time left. Ctrl+C stops it: conversations already read are kept (integrating keeps the batches it finished). When lines remain, the stop line prints the command that carries on, for example:

```bash
facthouse consolidate --all --data ~/.facthouse
```

**More than one Claude profile?** If you keep separate Claude homes (for example one for work and one for personal), give each its own store. Run init once per profile: type a different data directory each time, and type that profile's folder when init asks where the logs live. (Init's default for that question is `CLAUDE_CONFIG_DIR` when it is set, so setting it first also works.) Registering the server (step 3) also goes into one profile at a time: `claude mcp add` writes to the profile `CLAUDE_CONFIG_DIR` names in that terminal. The default profile, `~/.claude`, is what Claude Code uses when the variable is empty or unset; set to `~/.claude`, it is a different profile. When the store copies a different profile from the terminal's, init's printed command sets `CLAUDE_CONFIG_DIR` for that one command, or empties it for that one command, which Claude Code reads as the default profile; otherwise set it to that profile (or empty it for the default) before running the printed command.

**3. Add the server to your client, once for all your projects.** As soon as the store is written, init prints what to add. Your knowledge is not about one repository, so register the server where every project sees it:

- **Claude Code:** init prints a `claude mcp add --scope user …` command. Run it in a terminal (init prints it; it does not run it). After the global install it runs the installed server, with no version; for the default store it is the same on macOS, Linux and Windows (Git Bash or PowerShell):

  ```bash
  claude mcp add --scope user facthouse -- mcp-server-facthouse
  ```

  If you run init through `npx` without installing, it prints a version-pinned `npx` form instead (`cmd /c npx` on Windows). Already added with a pinned version, or moving from a project entry? Run `claude mcp remove --scope user facthouse` first (another store's own server name in place of `facthouse`; init prints the exact line). A project `.mcp.json` or a local entry with the same name replaces this one, version included, so remove an old project entry when you move to the user-level one. The command registers in one Claude Code profile: the one `CLAUDE_CONFIG_DIR` names in that terminal, or the default `~/.claude` when the variable is empty or unset. When the store copies another profile, init's printed command sets `CLAUDE_CONFIG_DIR` for that one command, or empties it for that one command, which Claude Code reads as the default profile; register each profile separately.
- **Cursor:** paste the snippet into `~/.cursor/mcp.json` (all projects), or `.cursor/mcp.json` in a project for that project only. After the global install the snippet runs `mcp-server-facthouse`; if a desktop app cannot find it (its PATH lacks npm's global folder, as with macOS apps opened from the Dock or a Node version manager), use the pinned `npx` entry init prints under the snippet.
- **Claude Desktop:** paste the snippet into `claude_desktop_config.json`.

Keep any other servers already in a file you paste into. Use a project file only for a store that belongs to that project. Restart the client. Optional rules, tool permissions and the copy kinds per client: [Integration](#integration).

**4. Check it worked.** In Claude Code, type `/mcp`. The server is named `facthouse` for the default store and `facthouse-<folder name>` for another one; a server added with `claude mcp add --scope user` needs no approval; one from a project `.mcp.json` waits for you to approve it. Once approved it should show as connected. From the terminal:

```bash
facthouse stats --data ~/.facthouse
facthouse search "Acme" --data ~/.facthouse
facthouse inspect --data ~/.facthouse
```

`stats` counts what is stored, `search` finds facts, and `inspect` writes a page you can open in a browser (read-only).

**5. Git Bash notes (Windows).** Ctrl+C stops the running command; it does not copy text. If text you paste starts showing `^[[200~` after leaving an interactive program, run `reset` and paste again.

**6. Undo.** Remove the facthouse entry from the client's MCP config (for the user-level Claude Code entry: `claude mcp remove --scope user facthouse`), and any optional PreCompact hook, rules or tool permissions you added from [Integration](#integration) or [Hooks](#hooks); restart the client. Deleting the store folder removes everything Facthouse saved, permanently:

```bash
rm -rf ~/.facthouse
npm uninstall -g @facthouse/mcp
```

```powershell
Remove-Item -Recurse -Force "$env:USERPROFILE\.facthouse"
npm uninstall -g "@facthouse/mcp"
```

## What you get

- **Local SQLite.** Optional Postgres. Isolation is the directory, not a column.
- **Entity graph.** People, organisations, projects, places, products — extracted, typed and linked.
- **Hybrid search.** BM25 + structured domain + entity-graph paths, merged via Reciprocal Rank Fusion. An embedding provider adds meaning as a fourth list; off by default.
- **In-session memory.** `get_session_context` is the same briefing as `memory://briefing`. Tools-only clients should call it at session start.
- **Immutable history.** Facts are never deleted, only superseded, or retired when the user says one was never right.

## How it works

One SQLite database. Three tables in it, not three databases: **Data** (what happened in the session) → **Information** (extracted facts) → **Knowledge** (integrated beliefs).

- **D** (`session_events`) — what was said (copied transcripts, or what the assistant records)
- **I** (`session_facts`) — what was just extracted, or `capture_fact`
- **K** (`facts`) — integrated knowledge

FTS5 (words) and optional embeddings (meaning) are indexes of **K**. They are not a second store. Semantic search is off unless you turn it on: `search "shellfish"` finds a shellfish fact, `search "food"` does not, until you choose an embedding model — a model is an opinion about what “similar” means.

Two speeds. **Copy** tails named transcripts into Data. **Extract** turns new transcript lines into self-contained facts (D→I). **Integrate** fits them into what the store already knows: domains, entities, duplicates, contradictions, the graph (I→K). `consolidate` is the umbrella: copy, extract, and integrate together. Extract is capped at 50 lines per run, so a first backfill is never spent on the lot; when extract runs, it takes the oldest 50 lines. Consolidation does not invent a sentence nobody said.

Each step is done by one run at a time, and the two steps are separate: one run can extract while another integrates. So `facthouse consolidate --extract --all` can read a long backlog in one terminal while `facthouse consolidate --integrate` integrates, in another, what it has found so far. A run holds a step only while it does it, so a full `consolidate` run in its extract leaves integrate free, and its integrate leaves extract free. A second run of the same step is refused and says which run holds it and since when; nothing waits for a run you started. A run integrating keeps the step until its conversation summaries are written, so each summary follows the one before it. While a run you started is active (from the start of its copy), the server's automatic runs and the assistant's `consolidate` copy but run no model step, and say so. If one of them is extracting when you start a run, yours waits for it to finish the chunk it is reading (for integrate, the batch it has begun), then takes over. A run refreshes what it holds every 30 seconds, including during a long model call; if it loses a step, it stops at its next write and keeps what it had already written. A run that was killed frees its steps at once on the same machine (or within two minutes, if the system has already given its process number to another program), and from another machine after two minutes.

Two runs can share one local model. Once a local model is set up for extract, integrate uses it too, for domains, entities and summaries (reconcile and supersede still go to Claude), so with extract in one terminal and integrate in another both send it requests, and a host that answers one request at a time queues them. Facthouse adds no queue of its own, so each run is slower than alone. Measured with a 7B model on one GPU shared by two stores, on 0.60.2: extract took about 2.6 times as long and integrate about 1.5 times. That version still sent integrate's domain and entity calls whole, and some of those large calls timed out and fell back to the built-in rules (never to Claude); since 0.60.3 they go in groups of 10.

A hook cannot call MCP tools — those exist only on the assistant’s connection — and it must not wait for a model pass. So it does not invoke `consolidate`. It runs `facthouse notify …`, which tells the **already-running** server that a moment happened and returns at once. `consolidate` is the pipeline verb (MCP tool or CLI); the caller waits. `notify compaction` is that verb asked of the live server, asynchronously. `notify threshold` is a different policy (extract only, if due).

**Automatic**

| When | Copy | Extract (D→I) | Integrate (I→K) |
|------|------|---------------|-----------------|
| Facthouse MCP server starts | yes | yes (cap 50) | yes |
| A Facthouse tool or resource is called | yes, if sources named and JSONL grew | no | no |

**Callable**

| Call | From | Copy | Extract (D→I) | Integrate (I→K) |
|------|------|------|---------------|-----------------|
| `consolidate` | MCP tool or CLI. Caller waits. | yes | yes (cap 50) | yes |
| `facthouse notify compaction` | Other process (recommended PreCompact; we do not install). Does not wait. | yes | yes (cap 50) | yes |
| `facthouse notify threshold` | Other process. Does not wait. Not a copy-store hook. | no | yes, if due (cap 50) | no |

On a default copy store with no extra hooks, only the automatic table runs: Facthouse starts (all three), and copy on each Facthouse tool or resource call if named sources grew. Nothing new starts when the assistant's tool closes the connection. Facthouse does not cut a run already under way, but the tool may stop the server within seconds of closing; anything still waiting, or cut short, is integrated the next time Facthouse starts, or by `consolidate`. Due on threshold means at least 10 unexamined lines and two minutes since the last gated run. `consolidate --all` lifts the extract cap. Compaction is recommended PreCompact (`notify compaction`): same three steps as `consolidate`, on the running server, without waiting. We do not install the hook. Not a Stop hook. `record` wakes threshold extract on a record store — do not install record hooks on a copy store.

Storage needs Node. Intelligence needs a language model. By default that is the [Claude Code CLI](https://github.com/anthropics/claude-code) on your existing subscription. Without it, consolidation falls back to a built-in heuristic that **does not extract facts from transcripts**. `capture_fact` still stores facts, with no entities and no domain routing.

## How conversations get in

Two ways. Pick one per store.

| | Copy from transcripts | The assistant records |
|---|---|---|
| Who | Claude Code, Cursor or Grok Build (session logs on disk, under the client home) | Any MCP client with no log on disk (Desktop, …) |
| How | Name a source; Facthouse copies new lines from those logs into the store | Empty `sources`; the assistant calls `capture_fact` |
| First run | TTY walk-through, pick **copy**, pick the projects; init asks whether to copy existing logs, then whether to extract and integrate | TTY walk-through, pick **record** |

On a copy store, capture_fact is a correction for every MCP client, not only the one that writes JSONL. To use Claude Code and Grok Build on one store, name a `claude-code` source and a `grok` source with the same `cwd`: both copy in, and neither is asked to record. Do not also install record hooks on that store.

```bash
facthouse init
```

Pick copy, then what to copy. For Claude Code, init says how many conversations it found in how many projects, and asks whether to copy all of them, including projects you start later (Enter = yes: one source for the whole Claude home, no `cwd`). Every conversation in that home goes into this store, so keep work and personal in separate Claude homes. Type `pick` for the list of folders it has logs for (this folder first, then most recent) and take one or several by number (`1,3`, `1-3`) or a typed folder; `all` there is the whole home again, and `n` leaves copy off. Cursor and Grok Build ask for the folder. Init asks whether to copy existing logs, then whether to extract and integrate (Enter = all copied lines; a selection of 500 or more asks you to type the choice again). Decline extract to do that later with `facthouse consolidate` (`--all` takes the remaining waiting lines, never ones skipped as outside a 7-day or 30-day window; `facthouse consolidate --since 30d` makes the same choice later). After that, the server copies new lines when it handles a Facthouse call. Extract and integrate follow the table in [How it works](#how-it-works).

Compact (recommended): `facthouse notify compaction` — we do not install the hook. Not a turn-end Stop hook.

## MCP

Works with any MCP-compatible tool. Register it once for all your projects where the client allows it (Claude Code: `claude mcp add --scope user`; Cursor: `~/.cursor/mcp.json`). Default store: `~/.facthouse`. A different path is `"env": { "FACTHOUSE_DATA": "/absolute/path" }` on the MCP snippet. JSON accepts forward slashes on Windows.

Cursor consumes tools but not resources until a later adapter exists — `search_knowledge` and `get_entity` still work there; call `get_session_context` at session start.

Resources are context a client can load without a tool call. Whether they load on their own depends on the client: many attach a resource only when you choose it, and Cursor, Windsurf and Grok never fetch resources. The reliable path is `get_session_context`, which the server asks every client to call at the start of a conversation.

- `memory://briefing` — The session-start briefing: the store's key facts, open threads, the last consolidation (dated) and recent knowledge, under one size budget. A fact to hedge or check first is marked `(hedge)` or `(ask)` with its id, so the answer can be reported with `check_fact`; the last line says how many facts were left for search.
- `memory://profile` — Key facts only, most important first, under twice the briefing budget.

Both are read-only views over the same database the tools query. No second profile schema.

The budget is `briefing.max_tokens` in `config.json`: about 1,200 tokens by default (estimated as characters / 4, a Latin-script estimate; other scripts use more tokens per character). Set a number from 200 to 16,000 to resize it (values outside are clamped to that range), or `0` to turn the briefing off — the server then stops asking for a session-start call, and memory is reached through `search_knowledge`. `facthouse stats` shows the briefing's size against the budget.

### Tools

**Session**

- `log_event` — Log conversation events (messages, artifacts).
- `get_events` — Retrieve events from current or previous session.
- `get_session_context` — Working briefing (the same markdown as `memory://briefing`) plus facts captured in this session. Call at the start of every conversation if the client does not load resources.

**Reading**

- `get_entity` — Everything known about any named subject — person, organisation, project, place, product — and how it connects. When several rows share the name under different types, facts from all of them come back. Hyphens, underscores, and stray punctuation count as the same letters only when that does not join two names already stored as separate rows. If there is no entity by that name, facts that mention the wording still come back rather than an empty miss.
- `get_context` — Everything relevant to a topic (search + entity traversal)
- `search_knowledge` — Hybrid search across integrated knowledge

**Writing**

- `capture_fact` — Store a fact. On a copy store this is a correction for something extraction missed; on a store with empty `sources` it is how facts get in. The description the assistant sees is generated from that same rule.
- `check_fact` — Report the user's answer after checking a fact with them. Confirmed raises its confidence; denied (never right, not merely changed) retires it, kept in history and no longer returned.
- `consolidate` — Integrate pending facts into long-term knowledge. Extracts entities, resolves duplicates, detects contradictions, builds the knowledge graph.
- Inference tools — Opt-in, off by default (`inferences.enabled` in config.json). A hypothesis cites existing fact ids and stays pending until confirmed. Those tools are not registered until you turn the gate on. Consolidate never invents a sentence nobody said.

**Meta**

- `get_schemas` — Available domains and structure
- `get_stats` — Fact count, entity count, domain distribution, extract backlog, intelligence spend

## CLI

The MCP JSON starts the server via npx and does not need a global install. npm install -g puts facthouse on PATH for init, settings, stats, and inspect. The same CLI without PATH is npx -y -p "@facthouse/mcp" -- facthouse — pin the version; quote the package so PowerShell does not splat. -p and -- stop an older global binary winning. npx -y @facthouse/mcp with no -p / facthouse is the server; do not run it as a shell command for init, settings, or stats. The MCP paste starts the server. It does not put facthouse on PATH. To inspect the file from a terminal, see CLI below.

These CLI commands work in bash, zsh, and PowerShell. Quote @facthouse/mcp in PowerShell. Git Bash /c/... paths are not PowerShell; use C:/... and pass --data instead of cd or export. In Git Bash, quote a backslash path or write C:/... — unquoted \ is an escape. ~/ is expanded on every platform. WSL uses /mnt/c/.... FACTHOUSE_DATA on an MCP snippet applies only to that server process. A terminal facthouse command needs --data, FACTHOUSE_DATA in the environment that shell inherits, or a .facthouse store in this project. Hooks do not see mcp.json env.

<!-- x-release-please-start-version -->
```bash
npm install -g @facthouse/mcp@0.62.2
facthouse init --yes
```

If npm install -g fails because a command named mcp already exists, remove that leftover command and retry.

```bash
npx -y -p "@facthouse/mcp@0.62.2" -- facthouse init --yes
npx -y -p "@facthouse/mcp@0.62.2" -- facthouse settings --json
npx -y -p "@facthouse/mcp@0.62.2" -- facthouse stats
npx -y -p "@facthouse/mcp@0.62.2" -- facthouse inspect
```
<!-- x-release-please-end -->

| Job | Use |
|-----|-----|
| MCP server (what the client starts) | The JSON snippet. After `npm install -g`: `mcp-server-facthouse` with no version, which follows the install. Without one: `npx` with args `-y` and a **pinned** `@facthouse/mcp@…`. |
| `facthouse` on PATH | `npm install -g @facthouse/mcp@…`. It also updates every tool that runs `mcp-server-facthouse`; an entry that pins `@facthouse/mcp@…` with npx keeps its own pin. |
| Change extra knobs later | `facthouse settings` (or `settings --data <dir>`). Does not reset the file. |
| One CLI command, no PATH | `npx -y -p "@facthouse/mcp@…" -- facthouse …` |

#### `facthouse init [dir]`

The walk-through is how a human first-run writes `config.json`. Skip it and the server still creates the directory on first MCP boot.

On a terminal, init asks data directory, **copy transcripts vs assistant records** (default copy), and More settings (semantic search and models live inside More). `--yes` never prompts and leaves `sources` empty. `--web` prints a `127.0.0.1` URL and does not open a browser; `--yes` refuses `--web`. On a terminal, `--force` still asks those questions, then replaces the whole file; `--yes --force` is the silent reset. `--force` does not merge with the previous file.

```bash
facthouse init --yes
```

```bash
facthouse init --yes ~/my-memory
```

```bash
facthouse init --yes --force
```

The generated `config.json` is where you change consolidation behaviour — most notably `intelligence.provider` (`cli` by default; `heuristic` for a zero-dependency regex fallback, or `FACTHOUSE_PROVIDER=heuristic` at runtime). Init does not ask that field.

#### `facthouse settings`

Change extra knobs on an existing `config.json` (CLI model, timeout, optional local extract). Does not reset the rest of the file. Refuses if there is no `config.json` (this command does not create a store). `--json` / not a terminal prints the current knobs and does not write. `--web` is the same knobs on a local page (print URL, no auto-open).

On a terminal, settings first lists the directories this store copies from and asks whether to add another, remove one, or keep them. Adding one asks init's own questions (client, home, which projects). When a store copies from more than one client directory, settings says the conversations are combined in this store: add a second directory only when you want that, and only your own conversations (the person typing in each is treated as you). Removing a directory stops copying from it; lines already copied stay. `--json` includes `sources`. The `--web` page does not edit directories.

```bash
facthouse settings
```

```bash
facthouse settings --data ~/my-memory
```

#### `facthouse import`

Copies a client directory into the store once: an old profile, a backup, another machine's Claude Code, Cursor or Grok Build directory. It copies lines only (no model calls) and saves nothing in `config.json`, so the directory is not read again unless you also add it with `facthouse settings`. A conversation already in the store, through a source or an earlier import, is not copied twice, so running the same import again copies only what is new, and resumes one that was stopped with Ctrl+C.

```bash
facthouse import --from ~/.claude-old --data ~/.facthouse
facthouse import --from ~/.claude-old --since 30d --data ~/.facthouse
```

The client is detected from the directory (`--kind claude-code|cursor|grok` when it holds more than one). Point `--from` at the client's own directory (the one holding `projects/` or `sessions/`); a Facthouse store given to `--from` is merged instead (see [Merging another store](#merging-another-store)). `--since 30d` keeps conversations whose file changed in the last 30 days (whole conversations, by file time, not by the time each line was said); a backup tool that resets file times makes every conversation look recent, so more is copied, not less. On a terminal with no `--since`, import asks. Import only your own conversations: the person typing in them is treated as you. Then run `facthouse consolidate --all` with the same `--data` to turn the lines into knowledge; until you do, Facthouse reads the imported lines up to 50 per run (on start, threshold and compaction), after lines already waiting and ahead of conversations copied later. Automated runs (`claude -p`, Agent SDK) are skipped as they are for a source, and counted.

#### `facthouse record`

Inserts events directly into the database (no running server needed). Supported for demos and for stores that have no named source. Not the Claude Code or Cursor default — that is `sources` plus `facthouse consolidate`.

```bash
# From a hook (reads JSON payload from stdin):
echo '{"hook_event_name":"UserPromptSubmit","prompt":"hello"}' | facthouse record --role user

# With explicit content:
facthouse record --role user --event-type message --content "hello world"

# Options:
#   --role          user | assistant | system | tool (default: user)
#   --event-type    message | tool_call | tool_result | artifact (default: message)
#   --content-type  text | json | image | audio | binary (default: text)
#   --content       Event content (or pipe via stdin)
#   --speaker       Named participant when the transcript has one
#   --session-id    Target session (default: most recent)
#   --data          Data directory (default: FACTHOUSE_DATA, a .facthouse store in this project, or ~/.facthouse)
```

#### `facthouse consolidate`

Copy new lines from `config.sources`, extract candidate facts from them, and integrate the pending facts into knowledge. The one command that spends model calls:

```bash
facthouse consolidate
facthouse consolidate --copy            # copy only; spends nothing
facthouse consolidate --integrate       # pending facts to knowledge; no extract pass
facthouse consolidate --all             # extract the whole backlog now
facthouse consolidate --limit 200       # extract the oldest 200
facthouse consolidate --since 30d    # skip older lines not yet read (said over 30 days ago)

# Steps — named steps run, in order; none named means all three:
#   -c, --copy       copy new transcript lines into the store
#   -e, --extract    turn new lines into candidate facts (the model call)
#   -i, --integrate  classify, link, dedupe, supersede, embed
# Extract is capped at 50 lines per run so a first backfill is never spent on
# the lot; the run says how many remain. --all lifts the cap, --limit N sets it.
#   --json           print the result object instead of the summary
#   --data           Data directory (default: FACTHOUSE_DATA, a .facthouse store in this project, or ~/.facthouse)
```

`--since 30d` (or a date such as `2026-11-01`) skips older lines not yet read — waiting lines and set-aside chunks said before then: they are kept in the store, not read, and later runs leave them alone.

Honours the configured provider (by default `claude -p`). Empty `sources` makes the copy step a no-op. A source with no `cwd` copies every project in that home; set `cwd` to copy one project. Do not also run `record` hooks on a store with named sources.

#### `facthouse notify <moment>`

Tell the running MCP server that a moment happened. The server decides what to run and does it in the background, so a hook returns at once:

```bash
facthouse notify compaction   # client about to compact: copy new JSONL, extract, integrate (does not wait)
facthouse notify threshold    # events arrived: extract if the threshold is due

# Options:
#   --data     Data directory (default: FACTHOUSE_DATA, a .facthouse store in this project, or ~/.facthouse)
```

No server listening is not an error: the command says so and exits 0, and the next session start covers it. This is what the PreCompact hook calls.

#### `facthouse search <query>`

```bash
facthouse search "coffee"
facthouse search "coffee" --domain preferences
facthouse search "coffee" --json

# Options:
#   --domain   Prioritise a domain. Biases ranking; does not filter
#   --limit    Maximum results (default: 20)
#   --json     Emit the raw search payload
#   --data     Data directory (default: FACTHOUSE_DATA, a .facthouse store in this project, or ~/.facthouse)
```

`--domain` **biases ranking rather than filtering.** A hard filter would hide a fact filed under a near-synonym.

#### `facthouse stats`

```bash
facthouse stats
facthouse stats --json
```

Facts are immutable — superseded facts, and facts the user said were never right, are kept — so the current count and the total legitimately differ once anything has been superseded or rejected. The Engine line shows this command line's version and the store's format number; `--json` includes the answering binary's package version. Intelligence spend is calls, tokens, and elapsed time for extract / classify / entities / reconcile / supersede / summarise, with provider and model per stage. Embeddings are not that number.

#### `facthouse inspect`

Sample D, I, K, entities, and the graph. Writes a local HTML file under the data directory (not the cwd). Prints the path. Does not open a browser. The file is a memory export — treat it like `stats --json`. The same page also shows intelligence spend (Graph / Spend).

```bash
facthouse inspect
facthouse inspect --graph
facthouse inspect --layer k
facthouse inspect --json
facthouse inspect --entity Helios --limit 20 --output ~/inspect.html
```

`--layer health|d|i|k|entities|graph|all` prints terminal tables (newest-first, capped). `--graph` (the default when no `--layer` / `--json`) writes `inspect.html`. `--limit` is 10 for tables and 50 for the canvas. `--all` draws every node — a hairball, explicit. Search and type filter in the page can still reach a node that was outside the cap.

#### `facthouse doctor`

Lists every tool on this machine that launches Facthouse, the version each one pins and the store each one uses, and says what is out of step. It reads only: it never upgrades or changes a store, writes no file, and makes no model calls. It exits 1 when it finds a problem.

```bash
facthouse doctor
facthouse doctor --json
facthouse doctor --online    # also asks npm for the latest version, and your local model host
```

For each store it also shows how extract is doing: the models the store's settings name (resolved with this shell's environment, as `FACTHOUSE_DATA` is, so a variable such as `FACTHOUSE_PROVIDER` set only where a tool starts the server is not seen), how many lines are waiting, chunks set aside after failing twice (and the command that reads them again), whether extract has failed run after run, and the last run that called a model (lines, time, calls, and the context the host gave it). With `--online`, for a local model on Ollama it asks the host whether it is running, whether the extract and embedding models are installed, and what it has loaded now, with the GPU and CPU share `ollama ps` shows: another model loaded beside yours can push it onto the CPU, which makes extract slow. It only reads: it never loads, unloads or runs a model, and never changes the host's settings; it names the fix instead. A user name and password in a model host's address are not supported: Facthouse drops them before any request (and says so once), and never prints them.

It checks Claude Code (all-projects, local and approved project entries, plugins turned on in the profile, and hooks), Cursor (global, this folder, local plugins and `~/.cursor/hooks.json`), Claude Desktop, VS Code, Copilot and Windsurf, and names the clients it does not check. For Claude Code it reads this shell's profile (`CLAUDE_CONFIG_DIR`, else `~/.claude`) and every Claude home a store copies, and lists the profiles it read. A tool whose command is the installed `mcp-server-facthouse` (or, for a hook, `facthouse`) follows the install: doctor reports it at the version npm installed globally, and warns when a pinned tool sits beside such tools on one store, because the next `npm install -g` leaves the pinned one behind. Entries it cannot tell are running (a project server not yet approved, a plugin whose on/off state it cannot read) are listed separately and not counted. Problems include two versions on one store (move every pin on that store together), a pin older than the store it uses, and an old package name. It also warns when a project or local entry silently replaces your all-projects one, when a server is unpinned or asks for a range instead of an exact version, and when two stores copy the same conversations. A server with no store of its own uses `FACTHOUSE_DATA` from the environment it starts in; doctor assumes yours. From the client config files it prints only the Facthouse entries; other servers and their settings are never shown.

`facthouse --version` prints the command line's own version.

## Advanced

### Another store

The store is this directory. Clients share it by using the same path. A second store is a second directory, not a second install. The default MCP server name is `facthouse`. Splitting is not a filter on which client wrote the row.

One store for all your projects is the default. Make a second store only when knowledge must not mix — for example work for a client kept apart from personal — not to keep projects tidy: every fact already records the conversation it came from.

A non-default data directory prints a distinct MCP server name, so two stores can both be registered: init against each extra directory prints its own `claude mcp add` command (with `--env FACTHOUSE_DATA=…` after the name) and its own snippet. Example for a JSON config:

<!-- x-release-please-start-version -->
```json
{
  "mcpServers": {
    "facthouse-personal": {
      "command": "npx",
      "args": ["-y", "@facthouse/mcp@0.62.2"],
      "env": { "FACTHOUSE_DATA": "C:\\Users\\alex\\.facthouse-personal" }
    },
    "facthouse-work": {
      "command": "npx",
      "args": ["-y", "@facthouse/mcp@0.62.2"],
      "env": { "FACTHOUSE_DATA": "C:\\Users\\alex\\.facthouse-work" }
    }
  }
}
```
<!-- x-release-please-end -->

Point each store's `sources.cwd` (or hook `--data`) at that store only. Two directories do not isolate anything if both copy the same home. The reverse is deliberate too: one store can copy from several client directories (`facthouse settings`, add another), and their conversations are then combined in that store.

### Merging another store

`facthouse import --from <store>` merges another Facthouse store into this one, so two stores become one without losing anything and without model calls:

```bash
facthouse import --from ~/old-store --data ~/.facthouse --dry-run
facthouse import --from ~/old-store --data ~/.facthouse --domain-map facthouse-domain-map.txt
```

- **What travels:** every fact with its history (what replaced what, and when it was said), your checks and the decisions behind them, the people and things facts mention (matched to the ones already here, including you), every copied line, each conversation's running summary, how far extract had read, the spend history, and vectors from the same embedding model as this store.
- **The other store's `memory.db` is never changed.** The merge reads an upgraded copy of it, so a tool still pinned to an older Facthouse can keep using it until you switch over. Reading it may leave an empty `-wal` or `-shm` file beside a closed store; that is harmless.
- **Nothing is learnt twice.** Lines the other store already turned into knowledge are not extracted again, and its candidate facts are not integrated again. Lines it never extracted arrive as they were: run `facthouse consolidate --all` to process them (that spends model calls).
- **Identical facts are kept once.** A fact worded the same as one already here, in the same domain, is folded into it. Where one store still holds a statement the other had replaced, the later replacement wins when the dates settle it. The rest (up to 25) become open questions for you to settle; above 25 they are listed and nothing is flagged.
- **Run `--dry-run` first.** It works on a copy of this store, changes nothing, prints what the merge would do, and writes a suggested domain map (`facthouse-domain-map.txt` in the current folder) that folds domain names differing only in punctuation, such as garden-plans and garden_plans. Edit it and pass it with `--domain-map`.
- **It refuses rather than guesses:** while an app is using this store (close it first), when both stores hold different lines of the same conversation, when there is not enough disk space or the result would pass `retention.disk_budget`, and for Postgres stores.
- **It takes a backup first** (in this store's `backups` folder). A merge stopped part-way is finished by running the same command again.
- **Close the apps that use either store first.** The other store is read through a copy made in your temporary folder (which needs room for it); a merge killed part-way can leave that copy behind (a `facthouse-merge-…` folder there), and it holds everything the other store knew, so delete it.
- With `temporal.mode` set to `bitemporal`, a merged-in fact counts as believed from when the other store learnt it, so as-of answers for moments before the merge change.

Afterwards, point the tools that used the other store at this one, add the other store's client directory as a copy source (`facthouse settings`), and keep the old store folder until you are sure nothing is missing.

### Updating

If your tools run `mcp-server-facthouse` and your hooks run `facthouse` (what init prints after `npm install -g`), one command updates them all; then restart each client:

```bash
npm install -g @facthouse/mcp@<version>
```

An entry that pins `@facthouse/mcp@…` with `npx` keeps that version until you change its pin. `facthouse doctor` lists every tool that launches Facthouse and the version each one uses.

### Upgrades and older versions

Each store records which Facthouse versions may change it, and the database itself enforces it. Several tools can share one store while pinned to different versions; that is safe, but only the newest of them can save.

When a newer version opens an older store, it first copies it into the store's `backups` folder (the newest two copies are kept), then upgrades it one step at a time, each step whole or not at all. Two tools opening the store together do not both upgrade it. If the copy cannot be made (a full disk, say), nothing is changed and the message says what to do. An MCP server answers its client's start-up first and upgrades once the client has connected; a tool called meanwhile waits a while for it. While a large store is being copied and upgraded the server cannot answer anything, pings included, so the first minute after updating a big store can look stalled. If another app is changing the store at that moment, each wait for it can add up to 5 seconds of silence.

After an upgrade, an app still pinned to an older version can read the store but not change it. Facthouse 0.51 and earlier fail when they try to save, with `no such function: update_facthouse_engine_schema_check` or a message that no session is active (they cannot save their session either); later versions say the store needs a newer Facthouse. For a while after the upgrade, the session briefing says so too. **Move every app that uses one store to the same version together, and update the global `facthouse` command with them:** hooks run that command, and a hook running Facthouse 0.51 or earlier loses the lines it records until it is updated.

```bash
facthouse upgrade --data ~/.facthouse              # upgrade now, after a copy
facthouse upgrade --data ~/.facthouse --no-backup  # no copy, so no way back
```

To go back, stop every tool that uses the store, then replace `memory.db` with a copy from `backups` and delete `memory.db-wal` and `memory.db-shm` beside it. That discards everything saved since the copy was made, and a version older than the copy's own format still cannot change it.

Other SQLite tools can read the store but cannot change it. `facthouse record`, run from a hook, never upgrades a store: when it cannot write, it keeps the line in the store's `held` folder (raw conversation text, outside the database) and the next version that can change the store adds it. `facthouse stats` shows how many are waiting. A line held by a version of `facthouse` that can change the store is added when the server is next told about new lines, or at the next open.

On Postgres the same rule holds, set on each connection. No copy is made: the database is yours to back up. A connection pooler may reject the per-connection setting when connecting or drop it between transactions (PgBouncer in transaction mode does), so connect to Postgres directly.

### Postgres (optional)

SQLite is the default and needs no extra software. To use Postgres instead, set `storage.provider` to `"postgres"` in that store's `config.json`, or `FACTHOUSE_STORAGE=postgres` on the MCP entry, and set `FACTHOUSE_POSTGRES_URL` to a `postgres://` (or `postgresql://`) URL. The password belongs in the environment, not in `config.json`. If the URL is missing or the server cannot be reached, Facthouse stops; it does not create a SQLite file.

The data directory is still the memory: `config.json` and the scheduler socket live there. Tables live at the URL. Two memories need two directories and two databases. On Postgres the consolidation lease is also a session advisory lock held on a connection kept open for the whole run. When that connection drops, Postgres releases the lock. A stale lease row can be taken only by a run that holds the lock.

Init does not ask which engine to use. `facthouse init --yes` still writes sqlite.

Example — placeholders only; do not put a real password in a committed file:

<!-- x-release-please-start-version -->
```json
{
  "mcpServers": {
    "facthouse": {
      "command": "npx",
      "args": ["-y", "@facthouse/mcp@0.62.2"],
      "env": {
        "FACTHOUSE_DATA": "C:\\Users\\alex\\.facthouse-work",
        "FACTHOUSE_STORAGE": "postgres",
        "FACTHOUSE_POSTGRES_URL": "postgres://USER:PASSWORD@localhost:5432/facthouse"
      }
    }
  }
}
```
<!-- x-release-please-end -->

### Copy versus record

Choose one mechanism per store.

**Recommended — copy.** Name a `claude-code`, `cursor` or `grok` source and run `facthouse consolidate` from the CLI first. With no `cwd` it copies every project in the home, including ones started later; with `cwd` only that project. The MCP server also copies at session start and when it handles a call. Codex is a later adapter. Unknown `kind` values are rejected.

```json
{
  "sources": [
    {
      "kind": "claude-code",
      "home": "~/.claude",
      "cwd": "C:\\dev\\app"
    }
  ]
}
```

Automated Claude Code runs are skipped: a one-off `claude -p`, an Agent SDK program or the GitHub action writes a transcript too, but its user turns are text a program wrote, and copying them would store that text as things you said. Claude Code marks those sessions in the log itself; logs too old to carry the mark are skipped only when they ran in a temporary folder. A session marked with a surface Facthouse does not know is copied, and named once on stderr. A conversation this store had already started copying carries on, from any copy of it (a moved or backed-up home). `facthouse stats` counts each skipped run once. To copy them as well, add `"include_automated": true` to the `claude-code` source; other kinds refuse it, because Cursor and Grok Build logs carry no such mark and are copied as before.

`home` is the client config dir (`~/.claude` or `~/.cursor` — path examples, not extra discovery). Cursor is `"kind": "cursor"` and `home/projects/*/agent-transcripts/**/*.jsonl` only — not Composer SQLite. Cursor encodes `C:\\dev\\app` as `c-dev-app` (Claude Code uses `C--dev-app`). A first backfill of more than 50 lines takes several runs, or one `facthouse consolidate --all`.

**Alternative — record, no sources.** Leave `sources` empty. Pipe a client hook payload into `facthouse record` if you have one. MCP `log_event` / `capture_fact` keep working.

Do not install record hooks on this store — both write the same rows. Facthouse does not detect or rewrite existing hook configs.

### MCP-only record mode

To skip the wizard (record only — no transcript copy), paste this. The server creates `~/.facthouse` on first boot; you are not asked those questions.

<!-- x-release-please-start-version -->
```json
{
  "mcpServers": {
    "facthouse": {
      "command": "npx",
      "args": ["-y", "@facthouse/mcp@0.62.2"]
    }
  }
}
```
<!-- x-release-please-end -->

### Hooks

PreCompact `notify compaction` is the useful one: when the client is about to compact, a short-lived hook tells the **running** server, and the hook returns at once. The server copies new JSONL lines, then extracts and integrates — compaction does not delete the transcript, and the hook does not photocopy the live window. Init prints this JSON with `--data` filled in. Paste into Claude Code `.claude/settings.json` (user or project). We do not install it. Do not install a Stop hook. Do not install record hooks on this store — both write the same rows.

`mcp.json` `env` is **not** visible to hooks. Pass the same `--data` (or set `FACTHOUSE_DATA` in the environment the client itself inherits). The command must invoke the CLI (`facthouse`), never the server binary. After the global install it is `facthouse notify compaction --data …`, which follows the install like everything else (init prints it). Without a global install, use `npx -y -p` with a pinned version, quoted if the hook runs PowerShell, and `--` before `facthouse` so an older global binary on PATH cannot win: `npx -y @facthouse/mcp` with no `-p` / `facthouse` starts the MCP **server** and hangs a hook.

<details>
<summary>PreCompact hook JSON</summary>

```json
{
  "hooks": {
    "PreCompact": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "facthouse notify compaction --data /absolute/path/to/the-same-store"
          }
        ]
      }
    ]
  }
}
```

Without a global install, the command is pinned:

<!-- x-release-please-start-version -->
```json
"command": "npx -y -p @facthouse/mcp@0.62.2 -- facthouse notify compaction --data /absolute/path/to/the-same-store"
```
<!-- x-release-please-end -->

</details>

PreCompact `notify compaction` asks the running server to consolidate: copy the newest JSONL lines, extract, integrate. The hook returns at once; the server does the work. We do not install a turn-end Stop hook. On Windows the `--data` path is the same absolute directory you put in `FACTHOUSE_DATA` (for example `C:\\Users\\alex\\AppData\\Local\\Temp\\facthouse-try`).

Frequent incremental copying interleaves conversations on the global sequence: a long chat kept open is sliced between other chats. Extract progress is per conversation, so a timeout in one chat does not discard another. Shrinking `extraction.batch_size` means more extract calls (more chances of a timeout), not a store-wide hold-all. `facthouse stats` reports unextracted lines against that extract watermark. A chunk that fails in two runs in a row, while other calls in those runs succeed, is set aside so its conversation carries on; its lines are kept, `stats` and `consolidate` report it, and `facthouse consolidate --retry-quarantine` reads it again. When extract itself keeps failing (two runs in a row that tried to extract, where the configured extract model stopped or read nothing cleanly), `facthouse stats`, `get_stats` and the start-of-session briefing say so and why, until one run reads cleanly with that model. The lines are kept meanwhile, unless the CLI fallback read them instead (billed).

If the MCP server does not start, or lists no tools, check the package version the client actually spawned. A global `facthouse` on PATH can be years behind the pin in this README. `facthouse doctor` lists the version every tool pins. Diagnose with `facthouse stats --data <dir>` (the CLI prints whether the scheduler is listening) and by inspecting `serverInfo.version` from `initialize` plus `tools/list` over stdio. `0.2.x` answers `initialize` then throws on `tools/list`.

### Embeddings, model, timeout, bitemporal

Set `embedding.provider` in `config.json` to `"ollama"` (local, no API key) or `"voyage"` (hosted), run `facthouse consolidate`, and `search "food"` starts returning the allergy. Facts are embedded when they are consolidated. Voyage applies a **3 requests/minute** rate limit until a payment method is on the account.

Meaning-search is an exact scan of stored vectors when the set is small. When that set is large (default 32 MiB of the current model), an HNSW index of those vectors is used instead: in-process on SQLite, or a Postgres `vector` sidecar when the extension is enabled. Small stores stay exact. A missing engine keeps exact search and prints a warning; Facthouse does not install a native addon. `embedding.ann` is `null` (auto), `false` (never), or `true` (force when the engine allows). This does not turn embeddings on.

`intelligence.cli.model` and `intelligence.cli.timeout_ms` are extra knobs. First-run More settings (Y) can write them; later, `facthouse settings`. Init does not ask `intelligence.provider`; `FACTHOUSE_PROVIDER=heuristic` is the kill-switch. The heuristic fallback **does not extract facts from transcripts**.

Unnamed user-channel speech is attributed to the store's owner; a display name still does not create a person. Extra backing (assent, a tool observation, a different speaker restating) is recorded, not scored, unless the store sets `interlocutor` ranking weights in `config.json`. The engine ships none. Weight keys match the speaker string as stored, so two people with the same name share a key.

Set `temporal.mode` to `bitemporal` to record when the system retracted a belief, so search can answer what the store believed at an instant.

### Intelligence spend

`facthouse stats` and `get_stats` report billed consolidation calls: tokens, elapsed time, and the provider plus model on each stage (extract, classify, entities, reconcile, supersede, summarise). A run that did not report tokens omits those fields rather than showing zero. Embeddings are a different API and are not this number.

Optional `intelligence.token_budget` caps billed consolidation per provider on rolling windows (`cli`, `sampling`, and `api`). Unset is unlimited. Local HTTP extract is not billed. When it stops and the CLI takes over for the rest of a run, those CLI calls are billed and count against the cap, checked after every batch.

At the start of a run, if the window is already full, consolidate skips extract, holds every mark where it was, and does not fall back to the heuristic. During a run it checks again after each extract batch. The batch already in flight finishes (so a run can go past the cap by one batch), then extract stops before the next batch. Marks stay on the last batch that finished — they are not moved over events that were not examined. Integrate is checked before it starts and again before every batch of facts it takes (`integrate.batch_facts`, 50 by default). If the cap is already reached before it starts, it does not start, and the session facts stay unclaimed for a later run. If the cap is reached part-way, the batches already committed are kept and integrate stops before the next one, so it can go past the cap by at most the batch in hand; the rest wait for a later run.

That stop is a normal finish. The command exits 0. It prints one line for each stop: tokens used and remaining, the cap name, when the oldest usage in the window ages out, and how many lines are still unexamined (for extract) or that integrate stopped part-way and how many facts are still waiting (for integrate). The same fields are on the `consolidate` tool result, including the count of facts still waiting after an integrate stop, which has a field of its own when extract also stopped. The partial run's real token usage is still recorded. The next consolidate continues from those marks once the window has room.

Stats and inspect Spend show used and remaining on each cap, and when oldest usage in that window ages out (`resets`).

```json
"intelligence": {
  "token_budget": {
    "cli": { "week": "10M" }
  }
}
```

`hour`, `day`, `week`, and `month` are rolling. Omit a scale to leave it unlimited. Remaining room is on `facthouse stats`, `get_stats`, and inspect Spend. Set the cap in this store's `config.json` — there is no budget command.

Optional local intelligence is a different switch from embeddings. Add `intelligence.http` on an OpenAI-compatible host. The protocol is `POST /v1/chat/completions`; only the port changes:

| Host | Typical URL |
|------|-------------|
| Ollama | `http://localhost:11434/v1` (the default if you omit the URL) |
| LM Studio | `http://localhost:1234/v1` |
| vLLM | `http://localhost:8000/v1` |
| llama.cpp | `http://localhost:8080/v1` |

The model string is whatever that host lists. `GET {base_url}/models` prints the names. `nomic-embed-text` is embed-only and will not extract. If the host is up and serves exactly one chat model, Facthouse uses it for this run and tells you to pin `intelligence.http.model`. If several chat models are listed, set that field; extract will not guess.

Extract and summarise then use that host; reconcile and supersede stay on the CLI unless you list `intelligence.stages`. Each stage can set on-fail to cli, http, or none (see the JSON below). When HTTP extract stops for a run (the host is down, or the model cannot follow the extract format), the rest of that run goes to the CLI by default (counts against the CLI token budget). A prompt that does not fit the host's context window is split and read again on the same host, never sent to the CLI. Some hosts cut an over-long prompt and answer anyway: Facthouse checks each answer against the prompt size the host reports, and on Ollama against the window the host has loaded; an answer whose prompt was cut is not used, and that chunk is read again in smaller parts. A window known to be under 8,192 tokens holds the lines and says so; raise the context length on the host. Contradiction defaults to none — no provider switch. none holds the extract watermark — it does not fall through to the heuristic. First-run More settings (Y, after the recommended path) can set the host, model, and extract on-fail. Later, `facthouse settings` merges those knobs into an existing file without resetting it. `facthouse inspect` Spend shows the same knobs and copies JSON; it does not save `config.json`.

Facthouse learns the context window the host has loaded for the model (on Ollama from `/api/ps`; on other hosts from the error when a prompt does not fit) and fits each call to it: when the window is small, the earlier lines sent for context, the related facts, the summary, closed topics and referents are shortened (the store's domains and entity types never are), and a chunk too big for one call is split before it is sent. A single line that still does not fit is sent once more without the lines around it; facts from that read are kept with lower confidence. If the host has reported its window and still refuses or cuts that short prompt, its real window is smaller than it reports, and extract stops for the run and says so; otherwise that line's conversation is paused there. Give the model at least 8,192 tokens of context; a larger window means fewer calls. Each answer is capped at 1,500 tokens (one resend of a single long line may use up to 3,000), and each call has 120 seconds by default (`intelligence.http.timeout_ms`), which assumes a GPU; a CPU-only host may need longer. Local extract shares the GPU with anything else you run on it. Use a text model, not a vision model: on one machine (an 8 GB laptop GPU, an 8,192-token window), `qwen2.5:7b` read each of four 40-line synthetic conversations in one call, in 14 to 42 seconds, while the vision model `qwen2.5vl:7b` needed up to seven calls for one of them and could not read another at all. Models that think before they answer have not been measured with HTTP extract. After each run, a few lines say the window, where it came from, and how many prompts and lines had to be read again and why (`FACTHOUSE_DEBUG=1` prints each as it happens). If a chunk fails, only its conversation is paused there; the others are read, and lines the paused conversation never sent go back to `--limit`.

The live scripts `npm run test:http-intelligence` and `npm run test:http-extract` have passed on `qwen2.5:7b`.

```json
"intelligence": {
  "http": {
    "base_url": "http://localhost:11434/v1",
    "model": "qwen2.5:7b"
  },
  "stages": {
    "extract": { "provider": "http", "on_fail": "cli" },
    "summarise": { "provider": "http", "on_fail": "cli" },
    "reconcile": { "provider": "cli", "on_fail": "none" },
    "supersede": { "provider": "cli", "on_fail": "none" }
  }
}
```

### CLI demo (no transcript source)

Throwaway store, not the capture path for a real Claude Code or Cursor home. These three lines are typed in.

<!-- x-release-please-start-version -->
```bash
export FACTHOUSE_DATA=/tmp/facthouse-demo
om() { npx -y -p "@facthouse/mcp@0.62.2" -- facthouse "$@"; }

om init --yes

om record --role user --content "I prefer dark mode in every editor, and I never want telemetry enabled."
om record --role user --content "I am allergic to shellfish, so avoid seafood restaurants when booking anything."
om record --role user --content "My colleague Robin at Acme is leading the Atlas migration project this quarter."

om consolidate
om search "Atlas"
om stats
```

```powershell
$env:FACTHOUSE_DATA = Join-Path $env:TEMP "facthouse-demo"
function om { npx -y -p "@facthouse/mcp@0.62.2" -- facthouse @args }
om init --yes
om record --role user --content "I prefer dark mode in every editor, and I never want telemetry enabled."
om record --role user --content "I am allergic to shellfish, so avoid seafood restaurants when booking anything."
om record --role user --content "My colleague Robin at Acme is leading the Atlas migration project this quarter."
om consolidate
om search "Atlas"
om stats
```
<!-- x-release-please-end -->

`allergies` is not a domain Facthouse ships. The engine has no built-in vocabulary — it read the conversation and decided that fact needed a home. A domain **biases ranking rather than filtering**. Clean up: `rm -rf /tmp/facthouse-demo` (Git Bash / macOS / Linux) or `Remove-Item -Recurse -Force $env:TEMP\facthouse-demo` (PowerShell).

## Integration

Facthouse's tool descriptions tell assistants when to search and when a correction is worth staging. They are not how Claude Code conversations enter the store — that is copy from a named source.

### Without configuration

Claude Code, Cursor or Grok Build: name a `sources` entry (a whole home, or one project with `cwd`) and run `facthouse consolidate` from the CLI first. MCP session start also copies. `capture_fact` is there if the assistant needs to correct or add something copy-plus-extraction will not produce.

Clients with no copy adapter still rely on `log_event` / `capture_fact` until their adapter exists.

### Hook points

| Hook point | When | What to call | Why |
|---|---|---|---|
| Session start | Conversation begins | `get_session_context` (or the `memory://briefing` resource) | The assistant starts with the store's key facts, within the briefing budget |
| Correction | A durable fact is missing from the store | `capture_fact` | Optional; Claude Code conversations are already in `session_events` via copy |
| Pre-response search | Before generating a reply | `search_knowledge`, `get_context` | Responses informed by stored knowledge |
| Pre-compaction | Before context window compression | `facthouse notify compaction` | The server copies new lines, extracts, integrates |
| Natural breakpoints | Topic change, task completion | `consolidate` (optional) | Keeps the knowledge graph current |

**On pre-compaction:** `facthouse notify compaction` asks the server to consolidate. It is not a `record` hook.

### Claude Code

Create `.claude/rules/facthouse.md` in your project (or `~/.claude/rules/facthouse.md` globally):

```markdown
# Facthouse

- Conversations are copied from the named Claude Code source (first backfill: `facthouse consolidate` on the CLI)
- Do not install record hooks on this store — both write the same rows.
- At the start of a conversation, call `get_session_context` (the briefing) unless the `memory://briefing` resource is already loaded
- Before answering questions this store might already know, call `search_knowledge`
- Call `capture_fact` only to correct or add something that is not in the transcript
- When the conversation is getting long, call `consolidate` (or rely on PreCompact `facthouse notify compaction`)
- At natural breakpoints (topic change, task completion), call `consolidate` to keep the knowledge graph current
```

To allow Facthouse tools without per-call approval prompts, add to the `permissions.allow` array in `.claude/settings.json`:

```json
{
  "permissions": {
    "allow": [
      "mcp__facthouse__*"
    ]
  }
}
```

### Cursor / Windsurf

On [Cursor Directory](https://cursor.directory/plugins/facthouse), **Add to Cursor** is per component: click it on the MCP server and again on the rule. That boots a record store at `~/.facthouse` — no `facthouse init`. The Hooks tab is Copy into `~/.cursor/hooks.json`, not Add to Cursor. To copy Agent transcripts, run `facthouse init`, pick copy, kind cursor.

Add to `.cursorrules` (Cursor) or `.windsurfrules` (Windsurf) in your project root:

```
Facthouse memory is available. Follow the server's instructions: they say whether to call `get_session_context` at the start. Use the facthouse skills to save and search; without them, call `search_knowledge` before answering questions about past work, `get_entity` for a named person or project, and `capture_fact` only to correct or add what was missed.
```

The installable Cursor and Claude Code plugin is `plugins/facthouse`. It ships this same rule.

Cursor and Windsurf consume tools but not resources, so the briefing reaches them through `get_session_context`. Cursor conversations themselves are copied with `kind: "cursor"` (JSONL under `~/.cursor/projects/`, not the SQLite composer store).

Grok Build conversations are copied with `kind: "grok"`: `chat_history.jsonl` under `~/.grok/sessions/` (or `GROK_HOME`), not `updates.jsonl`. Reasoning, system lines, injected reminders and sub-agent runs (sessions a parent lists under its `subagents/`) are skipped.

### Claude Desktop / other MCP clients

No copy adapter yet. Tool descriptions handle search and optional `capture_fact`; conversations are not tailed until a later adapter exists.

## Reclaiming space

Facthouse logs raw conversation and tool output to `session_events`. On a store wired into an agentic client this becomes almost all of the database. A store measured in daily use held 47,000 events and 493 MB against 21 integrated facts.

`facthouse stats` reports the raw layer alongside the knowledge, including how much is reclaimable. To reclaim it:

```bash
facthouse prune                    # report only — nothing is deleted
facthouse prune --apply --vacuum   # delete, then rebuild the file
facthouse prune --skipped            # report lines skipped by a history window
facthouse prune --skipped --apply    # delete them (they were never read)
```

Set `retention.disk_budget` in `config.json` to a size such as `"2GB"`. Unset is unlimited; init does not write a cap. On SQLite (the default), when `memory.db` holds that much, new conversation lines stop being saved; lines already read that no fact cites are removed automatically first to make room. Reading waiting lines and saving facts go on until the store is a tenth larger (at least 4 MB more), so `memory.db` can be larger than the number you set; work already under way when that is reached finishes. A single line that stores more than half that room less 0.5 MB (1.5 MB when the room is 4 MB) is not saved until the number is raised. Facts are never deleted to meet it, and removing lines always works. On SQLite, compacting (`--vacuum`) copies the whole file so the operating system sees the smaller size; it is still a human step. On Postgres the number is the whole database's size, which removing lines does not make smaller: when it is reached, new lines stop being saved until the number is raised; nothing is removed automatically, and facts are not held back by it.

Extract does not have to read all of that tool output. `extraction.read` in `config.json` sets what it reads of tool lines: `all` (each line up to `extraction.max_content_length`), `excerpts` (the default: each tool line cut to the start of a file read or search, the start and end of command output with up to three error lines from the middle, or the new text of an edit; text in the middle of a long output is not sent), or `conversation` (only what was said; tool lines are skipped). An excerpt is cut from the line as it was copied, never rewritten, and each gap is marked in the text extract reads. In every setting, a tool result already sent once in the same conversation during a run is not sent again. Tool lines stay in the store whatever you choose: provenance and confidence still read them. The setting applies to lines not yet extracted. `facthouse settings` asks it, and `facthouse stats` shows it. `extraction.event_types` and `extraction.roles` still restrict what is examined at all, and `extraction.min_content_length` skips trivial lines.

**The rule is reachability, not age.** An event is removed only when all three hold:

1. Extraction has already read it. Anything ahead of the consolidation watermark is still input.
2. No fact's provenance cites it.
3. It has fallen outside its own session's most recent `extraction.working_memory_size` events — a spare so consolidation can still glance at recent raw notes. That window is evidence of the current topic, not a pronoun dictionary.

Lines skipped by choice (`7d`, `30d`, `--since`) are never pruned by plain `prune` or by the disk cap; `prune --skipped` deletes them on request.

No fact, entity, embedding or search result is affected. Deleting rows does not shrink the file on its own — that is `--vacuum`. Without a cap, nothing prunes automatically.

Two folders beside `memory.db` also hold conversation text and are not touched by `prune` or the disk cap: `backups` (copies taken before an upgrade, the newest two kept; what you prune stays in them until a later upgrade replaces them) and `held` (lines a hook held while the store could not be changed). `facthouse stats` shows the second, including any file set aside as `.bad` because it could not be added; rename one back to `.json` to try it again. Delete old copies from `backups` yourself if you need that content gone.

## Development

```bash
git clone https://github.com/gordonkjlee/facthouse
cd facthouse
npm install
npm run build
npm test
```

`npm test` always runs hermetic pipelines (fixture JSONL → copy → extract →
search) with a recording extractor, and skips live evals that need a real
model:

- Semantic recall needs Ollama with `nomic-embed-text`. Start it, then
  `npm run test:semantic`.
- The live first-fact eval needs the `claude` CLI. Run `npm run test:first-fact`.
- The live coding-store eval (warehouse-shaped Cursor transcripts) also
  needs the `claude` CLI. Run `npm run test:coding-store`.
- Local HTTP extract needs a chat model on an OpenAI-compatible host and
  `FACTHOUSE_HTTP_MODEL` (verified on `qwen2.5:7b`). Run
  `npm run test:http-intelligence`, and `npm run test:http-extract` for
  whole synthetic conversations fitted to the host's window.
- The recall benchmark asks a model questions about a synthetic store under
  three conditions (alone, with the server attached, and with the store's
  output handed over) and writes a local report under `.recall/`. It needs
  the `claude` CLI and spends model calls. Run `npm run test:recall`.

Each of those scripts fails rather than skips when its dependency is missing,
so a green run means the claim was actually verified rather than quietly
stepped over.

## Contribute

Issues and pull requests are welcome. Open an issue first if the change is more than a typo.

- Questions: [GitHub Discussions](https://github.com/gordonkjlee/facthouse/discussions)
- How to build and test: [CONTRIBUTING.md](CONTRIBUTING.md)

## License

MIT
