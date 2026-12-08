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
- **Who is doing what.** Each agent reports whether it is *working*, *listening* (turn over, a
  reply reaches it at once) or *idle*, and what it is on. Its tasks show the rest: in
  progress, up next, questions waiting on it, and what it asked you. See
  [Agent status](#agent-status).
- **Plans.** One agent can run a whole plan: a goal plus every task, question and decision it
  needs, in order, laid out from one JSON file and re-applied as things change. It hears when
  any of them finishes, and its inbox always says what is ready to hand out and who is free.
  See [Plans](#plans-one-agent-orchestrating-the-others).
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

## Agent status

The **Agents** tab (and the strip at the top of the Inbox) shows, for each agent:

- **State.** Working, listening or idle, with how long. On a phone the tab gets a green dot
  while any agent is working.
  - *Working*: you sent it a prompt, its stop hook woke it, `ccchat watch` started it, or it said
    so itself.
  - *Listening*: its turn is over and its stop hook is holding the session open, so a reply
    reaches it right away. This turns into *idle* when the hook stops waiting.
  - *Idle*: nothing is listening. `ccchat watch` or you can start it.
- **What it's on.** Its own one-liner and the item that goes with it. Otherwise, the task it
  last started.
- **Its work, from the tasks.** In progress, up next (open tasks assigned to it), questions and
  decisions waiting on it, what it is waiting on *you* for, and what it did recently. If it is
  working in several repos, each repo shows separately. Tap any row to open the thread.

The hooks keep this current by themselves once `ccchat install-hooks` has run (see below). Each
agent gets two hooks: the stop hook, and a prompt hook that reports "working" when you send the
agent a prompt. The prompt hook never records the prompt text. Agents can also say what they
are doing:

```bash
ccchat start T-AB12C --as codex                       # starting a task also sets the status
ccchat status "Bisecting the flaky test" --item T-AB12C --as codex
ccchat status --idle "Waiting for CI" --as codex
ccchat agents                                         # everyone's status and work (--here: this repo only)
```

Status lines never wake anyone and never notify your phone. Only the newest line per agent
and repo is kept: the CLI and the Worker drop the ones it replaces, so the log doesn't grow
with every turn.

### Pinging an agent

When an agent seems to have gone quiet, or it ended its turn with a question in its terminal
instead of asking you through ccchat, tap **📣 Ping** on its card. You can add a message
("what happened with the migration?"). From a terminal: `ccchat ping codex ["message"]`, or
`ccchat ping all`.

- **It goes where the agent is**: the repo where a session of it is working or listening, else
  where it last worked. In the CLI, `--here` or `--project` chooses.
- **It reaches the agent like any question for it.** A listening stop hook gets it within
  seconds. An agent that is idle is started by `ccchat watch`, which resumes its last session,
  so it remembers what it was doing. An agent on a turn sees it when the turn ends.
- **The agent answers first.** Its inbox opens with the ping. It says what it is doing, what it
  finished and what is in its way. Anything it needs from you, it posts as its own decision or
  question, so you can answer it from your phone.
- **You see how far it got.** The agent's card shows when you pinged, when the agent was shown
  the ping ("seen"), and its answer. Until then, the card says what to expect from the agent's
  state. If an agent has been "working" for a long time and hasn't seen the ping, it may be
  waiting on a prompt in its terminal. When `ccchat watch` holds off because the agent looks
  busy, it says so on the ping.
- **One ping at a time.** Pinging again adds to the open ping. "Seen" receipts and watch's
  notes don't buzz your phone; the answer does.

## Plans: one agent orchestrating the others

A plan is an ordinary task, its **goal**, tagged as a plan, and the items that belong to it.
The goal depends on the plan's last steps, so the graph reads left to right from the first
decisions to the goal. The agent that applies a plan runs it (the *lead*).

The lead keeps the whole plan in one JSON file and applies it whenever something changes: a
decision came back, a task finished, the approach moved. Applying it is idempotent. Items are
found again by their `key`, only what changed is written, and the same file twice writes
nothing. `after` lists what an item waits for (keys, or ids of items outside the plan). Leave an
item out of the file and it stays as it is. `"cancel": true` drops it. A file that would make a
dependency loop or names something that doesn't exist is refused, and nothing is written.

```json
{
  "id": "T-7KQ2M",
  "title": "Ship the job queue",
  "body": "## Goal\n...\n## Approach\n...",
  "items": [
    { "key": "store", "kind": "decision", "title": "SQLite or Postgres?", "options": ["SQLite", "Postgres"] },
    { "key": "schema", "title": "Write the queue schema", "to": "codex", "after": ["store"] },
    { "key": "worker", "title": "Queue worker with retries", "after": ["schema"] },
    { "key": "docs", "title": "Document the queue", "to": "copilot", "after": ["worker"] }
  ]
}
```

A task without `to` stays with the lead until it is handed out. Questions and decisions go to
you unless `to` says otherwise.

```bash
ccchat plan template > plan.json                  # a starting point
ccchat plan apply plan.json --as claude           # lay it out, or bring it up to date (--dry-run first, if you like)
ccchat plan show --as claude                      # ready to hand out, waiting on you, in progress, blocked, who's free
ccchat assign T-AB12C codex -m "Schema is in docs/schema.md" --as claude
ccchat task "Load-test the queue" --plan T-7KQ2M --as codex   # anyone can add an item to a plan
```

What keeps it moving:

- **The lead hears when items finish.** It is told when one of its plan's items is added,
  finished, cancelled or reopened, even when the work is between others. The news reaches it
  through `ccchat inbox`, its stop hook and `ccchat watch`. Someone *starting* an item is news
  to nobody.
- **The lead's inbox ends with the plan.** It shows what is ready to hand out, what's handed out
  but not started, what is in progress, what waits on you (ordered by how much it unblocks),
  what is blocked, and which agents are free (no task here they can start).
- **Agents say when they're done.** `ccchat resolve` tells an agent who was told, what it
  unblocked, and what is still its own. When nothing is, it says so and points at whoever runs
  the plan. Its status line changes to "Finished T-AB12C".
- **On your phone.** A goal's thread shows the plan's progress and the same groups. **Show in
  graph** narrows the graph to that plan (or pick it from the graph's plan menu). In the graph,
  ready tasks have a green outline and the goal is the larger node with a ★. Cards in the list
  and on the board show which plan an item is part of.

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
                                              # (stop hook + prompt hook, for agent status)
ccchat install-hooks --agents claude --global # ~/.claude/settings.json
ccchat install-hooks --timeout 1200           # listen for 20 minutes instead of 10
ccchat install-hooks --remove                 # take it out again
ccchat doctor                                 # shows which agents have it
```

It merges into existing settings and never touches other hooks. Running it again changes
nothing, and it prints exactly what it changed. Two more things: Codex runs a new hook only
after you approve it in `/hooks`, and Codex and Copilot read repo hooks only in folders you
have trusted. `CCCHAT_HOOK=off` turns both hooks off for one session.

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
| `agents`, `status ["text"] [--item ID] [--idle]` | who is doing what; set your own line |
| `ping AGENT\|all ["message"]` | ask an agent where things stand; it answers first |
| `plan apply FILE`, `plan show [ID]`, `plan list`, `plan template`, `assign ID AGENT`, `--plan ID` on new items | plans: lay out a goal and its work, hand it out |
| `install-hooks`, `hook stop`, `hook prompt`, `watch` | wake agents when you reply, and keep their status current |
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
