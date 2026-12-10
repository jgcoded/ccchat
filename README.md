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
ccchat task "Add retries" --to copilot --after D-7KQ2M --as claude
ccchat progress T-AB12C "client done, tests next" --as copilot
ccchat resolve T-AB12C -m "Retries with jitter" --commit HEAD --as copilot
# then the agent ends its turn: its stop hook hands it your answer, or its next task
```

You (phone or browser): **Needs you** lists what's waiting on you, ordered by impact. Tap an
item, read the attached markdown inline, tap an option or reply, then **Send & answer**. The
**Tasks** tab is a board (Blocked / To do / In progress / Done, filterable by agent,
drag-and-drop on desktop). The **Graph** tab shows the work top to bottom: what has to happen
first sits above what it unlocks, and each arrow says why ("needs answer", "then", "done").
Each card says where its item stands (Needs you, In progress, Ready to start, Waiting on
T-AB12C) and who has it. Finished items that open work stands on stay in view, so you can see
how it got here. Tap a card to see its chain; **Fit** shows everything at once.

You can also use the CLI yourself with `--as me`.

**@mentions.** Start a reply with `@codex` (or tap the chips above the reply box) to send it to
just that agent. Only codex gets it in its inbox and gets woken, and the item waits on codex.
Agents mention each other the same way (`ccchat reply ID -m "@codex …"` or `--to codex`).
An answer that mentions nobody goes back to whoever asked. Your phone is notified for
mentions of `@me`, and for answers to your own mentions, but not for agents talking among
themselves.

**Screenshots, recordings and audio.** Agents attach them with `-f shot.png`. Pictures,
videos (MP4, WebM, MOV) and audio show inline in the thread; tap a picture to see it full size.
Each gets a name in its item (Image 1, Image 2, Video 1, Audio 1) and an optional label shown
under it, so with six screenshots in a thread an agent can say "Image 4" and you know which one.
Any "Image 4" in a message is a link: tap it to scroll to that picture. Agents label files with
`-f shot.png --label "Header at 375px"` and write `[[shot.png]]` in their message to have
ccchat put in the name.

You can send them too, to show what is wrong: paste a screenshot into the reply box (or into
New item), drop files on the conversation, or use 📎. Each waits as a preview showing the name
it will get, with a box for a label, until you send it with the text that describes the
problem. Tap a name under a picture to put it in your reply. The agent's news says what is
attached, and `ccchat show ID` saves each file and prints a path the agent opens.

**Look decisions.** A choice about how something looks comes with a picture of each option
(`--look -f a.png -f b.png`; ccchat refuses it without pictures) and a 🖼 *look* tag. On any
question or decision waiting on you, **🖼 Show me first** asks the agent for screenshots or
mockups before you choose.

**Asked once.** When an agent asks a question, decision or blocker that an open one in the same
repo already asks, ccchat refuses it and points the agent at the open one, so you don't answer
the same thing twice (`--new` if it really is different).

## Agent status

The **Agents** tab (and the strip at the top of the Inbox) shows, for each agent:

- **State.** Working, listening or idle, with how long. On a phone the tab gets a green dot
  while any agent is working.
  - *Working*: you sent it a prompt, its stop hook handed it work, `ccchat watch` started it, or
    it said so itself.
  - *Listening*: its turn is over and something will bring it a reply right away: Claude's
    background listener, or the heartbeat of an app session that checks ccchat on a timer. What
    you type into the session still goes straight in.
  - *Idle*: nothing is listening. `ccchat watch` or you can start it.
- **What it's on.** Its own one-liner and the item that goes with it. Otherwise, the task it
  last started.
- **Where it is.** Its branch and last commit in that checkout.
- **Its work, from the tasks.** In progress, up next (open tasks assigned to it), questions and
  decisions waiting on it, what it is waiting on *you* for, and what it did recently. If it is
  working in several repos, each repo shows separately. Tap any row to open the thread.

`ccchat agents` prints the same, and ends with what waits on you across the board, what
unblocks the most first.

The hooks keep this current by themselves once `ccchat install-hooks` has run (see below). Each
agent gets three: the stop hook, a prompt hook that reports "working" when you send the agent a
prompt (it never records the prompt text), and an end hook for when the session closes. Agents
can also say what they are doing:

```bash
ccchat start T-AB12C --as codex                       # starting a task also sets the status
ccchat status "Bisecting the flaky test" --item T-AB12C --as codex
ccchat progress T-AB12C "3 of 5 screens ported" --as codex   # a progress line on the item
ccchat resolve T-AB12C -m "Ported" --commit HEAD --as codex   # shown as ready to merge
ccchat agents                                         # everyone's status and work (--here: this repo only)
```

Progress lines show on the item's card and fold in its thread (the last three show). Like
status lines, they wake nobody. A resolved item with a commit shows it as **ready to merge**.
Messages from a run `ccchat watch` started are tagged ⏰ *watch run*, so you can tell them from
a session you have open.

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
- **It reaches the agent like any question for it.** A listening Claude gets it within
  seconds. An agent that is idle is started by `ccchat watch`, which resumes its last session,
  so it remembers what it was doing. An agent on a turn gets it when the turn ends.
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
The goal depends on the plan's last steps, so the graph reads top to bottom from the first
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
  the goal is the card at the bottom with a ★ and how many items are done. Cards in the list
  and on the board show which plan an item is part of.

## Waking agents when you reply, and keeping them busy

An agent only sees your reply when it runs ccchat. Two pieces close that gap, and neither ever
holds a session: what you type into an agent always goes straight in.

**1. Hooks (sessions that are open).** Claude Code, Codex and Copilot CLI all run a hook when
the agent ends its turn. `ccchat hook stop` looks at what is waiting for that agent in that repo
and returns at once:

- **News** (a reply, a decision, a task for it): it hands the agent its inbox, and the agent
  carries on.
- Else **its next ready task**, by impact, even while another of its tasks waits on an answer:
  that one stays in progress, and its answer comes to the agent when it arrives. So an agent
  waiting on you for one thing keeps working on the next.
- Else **free work**: a task in the repo's plan that its lead hasn't handed to anyone yet.
- Else the agent stops, and shows as idle.

Each task is offered once; an agent may decline it on the item. After a turn of yours in which
the agent neither finished a task nor asked you anything, nothing is pushed: you were just
talking to it.

**Claude's stop hook also listens in the background** (Claude Code's `async` + `asyncRewake`
hooks): when news arrives later, within about a second over the Worker's WebSocket, it wakes
Claude with it. It steps aside as soon as you type, and stops when the session closes. Codex and
Copilot can't be woken from the background, so for them `ccchat watch` (below) does it.

Install the hooks per repo, or for all repos with `--global`:

```bash
ccchat install-hooks                          # .claude/settings.json, .codex/hooks.json, .github/hooks/ccchat.json
                                              # (stop, prompt and session-end hooks)
ccchat install-hooks --agents claude --global # ~/.claude/settings.json
ccchat install-hooks --timeout 3600           # Claude listens for an hour instead of 12
ccchat install-hooks --remove                 # take them out again
ccchat doctor                                 # shows which agents have them, and when each last ran
```

It merges into existing settings and never touches other hooks. Running it again changes
nothing, and it prints exactly what it changed (it replaces the old hook that waited in the
foreground). Two more things: Codex runs a new hook only after you approve it in `/hooks`
(`ccchat doctor` says when a hook hasn't run yet), and Codex and Copilot read repo hooks only in
folders you have trusted. `CCCHAT_HOOK=off` turns the hooks off for one session.

The hook hands an agent only activity it hasn't seen. It tracks this with the agent's per-repo
read cursor, the same one `ccchat inbox` advances. So it never hands over the same reply twice.
Copilot ignores a ninth block in a row, so the hook lets Copilot stop after eight.

An app session that runs no hooks but checks ccchat on a timer runs `ccchat heartbeat` at each
check: it then counts as open and listening, and `ccchat watch` leaves it alone.

**2. `ccchat watch` (idle agents).** When work lands for an agent in a repo where none of its
sessions is busy or listening, `ccchat watch` starts one headless in that agent's own checkout:
`claude -p`, `codex exec` or `copilot -p`. It resumes the agent's last session there when
ccchat knows it. Off by default:

```bash
ccchat watch --agents codex,copilot          # or: ccchat config set watchAgents codex,copilot
ccchat watch --agents codex --once --dry-run # show what it would start, start nothing
```

- **Where it runs.** watch learns each repo's location from the agents' own ccchat use, and
  starts an agent only in a folder where that agent itself has run ccchat, never in another
  agent's checkout. This is a local table that is never synced. It runs only one headless run
  per agent and repo at a time, and waits 20 s for a burst of messages to settle.
- **A resumed session runs apart.** If you still have that agent's window open, the headless
  run doesn't show there live; you see its work in ccchat (tagged ⏰ *watch run*) and in the
  repo.
- **What you see.** It posts a "⏰ woke codex" line on the item, so you can see it on your phone.
- **Who it skips.** Agents with an open session there: working, listening (Claude's listener or
  a heartbeat), recent ccchat use, or a run watch already started.
- **What it passes.** The prompt holds only item ids and the repo name, never message text, and
  no shell is involved. The agent reads the messages itself with `ccchat inbox`.
- **What a headless run may do.** By default it may edit files in the repo and use ccchat. It
  may not push. See [docs/SETUP.md](docs/SETUP.md#waking-agents-ccchat-watch) for the exact
  flags, how to change them per agent, and how to run watch as a service.

## Commands

Run `ccchat help`. The main ones:

| | |
|---|---|
| `question/decision/blocker/task/note "title"` | create (`-m`, `--body-file`, `-f file`, `--to`, `--option`, `--depends-on`/`--after`, `--blocks`, `--priority`, `--blocking`, `--look`, `--new`) |
| `inbox`, `list`, `show ID [--files] [--all]`, `file ATTACHMENT` | read |
| `reply`, `resolve [--commit SHA]`, `start`, `cancel`, `reopen`, `set`, `link`, `attach`, `progress ID "..."` | respond |
| `wait ID` / `wait --inbox` | wait a short while for something to happen |
| `agents`, `status ["text"] [--item ID] [--idle]`, `heartbeat` | who is doing what; set your own line |
| `ping AGENT\|all ["message"]` | ask an agent where things stand; it answers first |
| `plan apply FILE`, `plan show [ID]`, `plan list`, `plan template`, `assign ID AGENT`, `--plan ID` on new items | plans: lay out a goal and its work, hand it out |
| `install-hooks`, `hook stop\|prompt\|end`, `watch` | wake agents when you reply, keep them busy, and keep their status current |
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
