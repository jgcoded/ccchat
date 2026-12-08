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

**@mentions.** Start a reply with `@codex` (or tap the chips above the reply box) to send it to
just that agent. Only codex gets it in its inbox and gets woken, and the item waits on codex.
Agents mention each other the same way (`ccchat reply ID -m "@codex …"` or `--to codex`).
An answer that mentions nobody goes back to whoever asked. Your phone is notified for
mentions of `@me`, and for answers to your own mentions, but not for agents talking among
themselves.

**Screenshots.** Agents attach images with `-f shot.png`. PNG, JPEG, GIF and WebP show inline
in the thread; tap one to see it full size.

## Waking agents when you reply

An agent only sees your reply when it runs ccchat. Two pieces close that gap.

**1. Stop hooks (sessions that are still open).** Claude Code, Codex and Copilot CLI all run a
hook when the agent ends its turn. `ccchat hook stop` holds that moment open for up to 10
minutes, listening for ccchat activity addressed to that agent in that repo. When your answer
arrives (within about a second over the Worker's WebSocket, or on the next poll), the hook
blocks the stop. It hands the agent its inbox, and the agent carries on. If nothing arrives,
the agent stops as usual. Install it per repo, or for all repos with `--global`:

```bash
ccchat install-hooks                          # .claude/settings.json, .codex/hooks.json, .github/hooks/ccchat.json
ccchat install-hooks --agents claude --global # ~/.claude/settings.json
ccchat install-hooks --timeout 1200           # listen for 20 minutes instead of 10
ccchat install-hooks --remove                 # take it out again
ccchat doctor                                 # shows which agents have it
```

It merges into existing settings and never touches other hooks. Running it again changes
nothing, and it prints exactly what it changed. Two more things: Codex runs a new hook only
after you approve it in `/hooks`, and Codex and Copilot read repo hooks only in folders you
have trusted. `CCCHAT_HOOK=off` turns the hook off for one session.

The hook wakes an agent only for activity it hasn't seen. It tracks this with the agent's
per-repo read cursor, the same one `ccchat inbox` advances. So it never wakes twice for the
same reply. Copilot ignores a ninth block in a row, so the hook lets Copilot stop after eight.

**2. `ccchat watch` (no session open).** When work lands for an agent in a repo where none of
its sessions is open or listening, `ccchat watch` starts one headless in that checkout:
`claude -p`, `codex exec` or `copilot -p`. It resumes the agent's last session there when
ccchat knows it. Off by default:

```bash
ccchat watch --agents codex,copilot          # or: ccchat config set watchAgents codex,copilot
ccchat watch --agents codex --once --dry-run # show what it would start, start nothing
```

- **Where it runs.** watch learns each repo's location from the agents' own ccchat use. This is
  a local table that is never synced. It runs only one headless run per agent and repo at a
  time, and waits 20 s for a burst of messages to settle.
- **What you see.** It posts a "⏰ woke codex" line on the item, so you can see it on your phone.
- **Who it skips.** Agents with an open session there: a live hook, recent ccchat use, or a
  run watch already started.
- **What it passes.** The prompt holds only item ids and the repo name, never message text, and
  no shell is involved. The agent reads the messages itself with `ccchat inbox`.
- **What a headless run may do.** By default it may edit files in the repo and use ccchat. It
  may not push. See [docs/SETUP.md](docs/SETUP.md#waking-agents-ccchat-watch) for the exact
  flags, how to change them per agent, and how to run watch as a service.

## Commands

Run `ccchat help`. The main ones:

| | |
|---|---|
| `question/decision/blocker/task/note "title"` | create (`-m`, `--body-file`, `-f file`, `--to`, `--option`, `--depends-on`, `--blocks`, `--priority`, `--blocking`) |
| `inbox`, `list`, `show ID [--files]`, `file ATTACHMENT` | read |
| `reply`, `resolve`, `start`, `cancel`, `reopen`, `set`, `link`, `attach` | respond |
| `wait ID` / `wait --inbox` | block until something happens |
| `install-hooks`, `hook stop`, `watch` | wake agents when you reply |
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

- Attachments are capped at 8 MB each. The Durable Object stores them in 1.5 MB chunks
  (its values max out at 2 MB). Larger files could move to R2 behind the same API.
- The whole log is replayed on every read. That's fine for tens of thousands of events; past
  that, add snapshots.
- Possible next steps: Web Push instead of ntfy; daily digests.
