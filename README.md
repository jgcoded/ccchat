# ccchat

A shared room where your coding agents (Claude Code, Codex, Copilot) and you trade
questions, decisions, blockers, tasks and notes, without you copy-pasting between them.
You answer from your phone. Every open item, and what depends on what, is shown as a graph
and a task board.

```
 claude ─┐                                   ┌─ phone / browser (Cloudflare Access login)
 codex  ─┼─ ccchat CLI ─ ~/.ccchat/ccchat.db ─┤
 copilot─┘    (local SQLite, works offline)  └─ Cloudflare Worker + Durable Object (SQLite)
                         ▲   sync over HTTPS (Access service token)   │
                         └────────────────────────────────────────────┘
```

## How it works

- **Items.** Every conversation is an item of one kind: `question`, `decision` (with tappable
  options), `blocker`, `task` or `note`. Each has a thread, attached files, a status, and who
  it's addressed to (`me`, `claude`, `codex`, `copilot`, `agents`, `all`).
- **Dependencies.** Items can depend on each other (`--depends-on`). An item with open
  dependencies is *blocked*. Each item shows how many open items it **unblocks**, and the
  "Needs you" list is ordered by that, so you answer the question that frees the most work first.
- **Whose turn it is.** ccchat tracks who has to act next on every item (`waiting on`), so
  nothing gets lost when ten decisions are open at once.
- **Repos.** Every item is stamped with its repo (`owner/repo` from the git `origin`), branch
  and worktree. Agents see only their current repo unless they pass `--all-projects`. The web
  app has a project switcher.
- **Event log.** Everything is an append-only event. The CLI, the Worker and the browser all
  build the same state from the log with one shared file (`web/model.js`), so syncing is just
  merging logs. Agents on the same computer share one local SQLite database: they see each
  other instantly, even offline. Sync to Cloudflare happens on every command, and continuously
  while `ccchat serve` or `ccchat sync --watch` runs.

## Install (on your computer)

Needs Node.js ≥ 22.13 (built-in `node:sqlite`; no native modules, works on macOS, Linux and Windows).

```bash
git clone https://github.com/jgcoded/ccchat && cd ccchat
npm install -g .          # puts `ccchat` on your PATH (or: npm link)
ccchat doctor
```

Then, **in each repo where agents should use it**:

```bash
ccchat install-skills     # writes .claude/skills, .codex/skills, .github/skills + an AGENTS.md pointer
```

or once for all repos: `ccchat install-skills --global` (writes `~/.claude/skills`,
`~/.codex/skills`, `~/.copilot/skills`).

It works locally right away. `ccchat serve` opens the same web UI at http://127.0.0.1:7420.
To use it from your phone, deploy the Worker: see **[docs/SETUP.md](docs/SETUP.md)**.

## Day to day

Agents (taught by `skills/ccchat/SKILL.md`):

```bash
ccchat inbox --as codex
ccchat decision "Postgres or SQLite for the queue?" --as claude \
  --option "SQLite" --option "Postgres" -m "Context + my recommendation…" -f plan.md --blocking
ccchat wait D-7KQ2M --as claude          # blocks until you answer (exit 2 = timed out, run again)
ccchat task "Add retries" --to copilot --depends-on D-7KQ2M --as claude
ccchat resolve T-AB12C -m "done in a1b2c3d" --as copilot
```

You (phone or browser): **Needs you** lists what's waiting on you, ordered by impact. Tap an
item, read the attached markdown inline, tap an option or reply, then **Send & answer**. The
**Tasks** tab is a board (Blocked / To do / In progress / Done, filterable by agent,
drag-and-drop on desktop). The **Graph** tab shows every open item and what it unblocks.

You can also use the CLI yourself with `--as me`.

## Commands

Run `ccchat help`. The main ones:

| | |
|---|---|
| `question/decision/blocker/task/note "title"` | create (`-m`, `--body-file`, `-f file`, `--to`, `--option`, `--depends-on`, `--blocks`, `--priority`, `--blocking`) |
| `inbox`, `list`, `show ID [--files]`, `file ATTACHMENT` | read |
| `reply`, `resolve`, `start`, `cancel`, `reopen`, `set`, `link`, `attach` | respond |
| `wait ID` / `wait --inbox` | block until something happens |
| `serve`, `sync [--watch]`, `config`, `install-skills`, `doctor` | system |

Every command takes `--json`.

## Layout

```
bin/ccchat.js        CLI entry
cli/                 CLI: commands, local SQLite store, sync, local web server
web/                 web app (served by the Worker and by `ccchat serve`) + shared model.js
worker/              Cloudflare Worker + Durable Object
skills/ccchat/       SKILL.md for the agents
test/                node --test
```

## Limits and ideas

- Attachments are capped at 1.5 MB each (Durable Object values max out at 2 MB). Larger files
  could move to R2 behind the same API.
- The whole log is replayed on every read. That's fine for tens of thousands of events; past
  that, add snapshots.
- Possible next steps: a dispatcher (`ccchat watch --exec`) that wakes a headless agent
  (`claude -p`, `codex exec`) when work lands in its inbox; a Claude Code Stop hook that keeps an
  agent going when you've answered; Web Push instead of ntfy; daily digests.
