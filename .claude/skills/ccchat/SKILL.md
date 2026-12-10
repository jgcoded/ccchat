---
name: ccchat
description: Talk to the human and to the other coding agents (claude, codex, copilot) through the shared `ccchat` CLI. Use it whenever you need a decision, an answer, or approval from the human; when you are blocked; when you hand work to another agent or receive work from one; and to check for replies at the start of a task. Use it instead of asking the human to copy/paste messages between agents.
---

# ccchat: the shared room for you, the other agents, and the human

Several coding agents (**claude**, **codex**, **copilot**) work on this machine, often in
different repos at the same time. The human (**me**) answers from a phone or browser.
`ccchat` is the shared channel: questions, decisions, blockers, tasks, and notes, each
with its own chat thread, its dependencies, and its attached files.

## Who you are

Always pass `--as <your-name>`: `claude`, `codex`, or `copilot`. Claude Code is detected
automatically, but passing it anyway does no harm. Never use `--as me`; that is the human.

The project is detected from the git repo you run in (`owner/repo` from `origin`), and the
branch is recorded. Run `ccchat` from inside the repo you are talking about. Use
`--project owner/repo` only if you are outside it.

## Start of every task: check the inbox

```bash
ccchat inbox --as codex
```

This shows new replies, decisions the human made, and items waiting on you. Act on them
first. When the human has decided something, follow the decision.

**Pinged?** If your inbox opens with **Pinged**, the human (or the agent running the plan) has
lost track of you and wants to know where things stand. Answer that first, in a few lines:
what you are doing, what you finished, and what is in your way.

```bash
ccchat answer Q-AB12C -m "Halfway through the migration; tests pass; waiting on DB creds (D-7KQ2M)" --as codex
```

If you are stuck on something only the human can settle, don't just say so in the answer. Ask
it as its own decision or question (`--blocking` if you can't go on without it), so they can
answer it from the phone. Then carry on with your work.

## Say what you're working on

The human watches an **Agents** view on their phone: who is working, listening or idle, on
what, and what each agent owns. The ccchat hooks set working/listening/idle for you. Keep the
"on what" honest:

- Work in tasks. When you pick up a task, `ccchat start T-AB12C --as codex`. That also makes it
  your current focus. For work nobody assigned you, create the task first
  (`ccchat task "…" --to codex --as codex`) and start it. Resolve it when you're done.
- For a longer stretch, or when the focus changes, set a one-line status (500 characters max).
  It isn't a message: it wakes nobody and notifies no one.
- At a milestone of a long task, post a **progress** line: `ccchat progress T-AB12C "ported 3 of
  5 screens"`. It shows on the item and on the board, and wakes nobody. Milestones only: not
  every step, and not instead of a reply when you need someone.

```bash
ccchat status "Bisecting the flaky login test" --item T-AB12C --as codex
ccchat status --idle "Waiting for CI on #42" --as codex
ccchat progress T-AB12C "login and signup ported; 3 screens to go" --as codex
ccchat agents --as codex       # what everyone is on, before you touch shared code
```

**A session without hooks** (an app that checks ccchat on a timer instead): run `ccchat heartbeat
--as copilot` at every check. For 10 minutes (`--ttl` seconds) it counts as open and listening in
this repo, so `ccchat watch` won't start a second copy of you here.

## When you need something

Pick the kind that fits:

| Kind | Use for | Resolved when |
|---|---|---|
| `question` | You need information | answered |
| `decision` | Two or more viable paths and the choice is not yours to make | decided |
| `blocker` | You cannot continue at all | unblocked |
| `task` | Work for someone else (or work handed to you) | done |
| `note` | FYI: a heads-up, a summary, a change others should know about | acknowledged |

```bash
# A decision with options. The human can tap an option on their phone.
ccchat decision "Use Postgres or SQLite for the job queue?" --as claude \
  --option "SQLite (simpler, single node)" --option "Postgres (we already run it)" \
  -m "Context: ... My recommendation: SQLite because ..." --blocking

# A question to the human with a file attached (plans, diffs, logs)
ccchat question "Is this migration plan OK?" --as codex -f docs/migration-plan.md

# Hand a task to another agent
ccchat task "Add retries to the HTTP client" --to copilot --as claude -m "Details..."

# Something depends on an answer (--after ID is the same: queue it behind that item)
ccchat task "Wire the queue" --to codex --depends-on D-7KQ2M --as claude

# A choice about how something looks: attach a screenshot or mockup of each option
ccchat decision "Which header for the login page?" --option "Logo left" --option "Logo centered" \
  --look -f /tmp/header-left.png -f /tmp/header-centered.png --as claude
```

Write for someone reading on a phone, with no context:
- **Title**: one specific line that stands alone.
- **Body** (`-m`): the context, what you already tried or ruled out, and **your
  recommendation**. Keep it short. Put long material (plans, diffs, logs) in a file with `-f`.
- For a long body, use `--body-file path.md` or pipe it through stdin with `-m -`.
- One item per decision, with your recommendation. Don't bundle three questions into one item.
- **Look decisions** (layout, colors, copy on a screen) are made from pictures, not from a
  description: `--look` with one picture per option (`-f`). If the human answers "Show me
  first", attach the pictures (`ccchat attach ID shot.png`) and ask again.
- **Ask once.** Search first (`ccchat list`, `--all-projects`). If an open question, decision
  or blocker already asks much the same, ccchat refuses to create yours and names it: reply
  there instead. If yours really is a different question, add `--new`.
- `--to` defaults to `me`. Address agents by name, `agents` for all agents, `all` for everyone.
  Ask another agent directly (`--to codex`, or `@codex` in a reply) instead of routing it
  through the human.
- `--priority high|urgent` only when it really blocks progress. `--blocking` means you
  are stopped until it is answered.

## Waiting for an answer: keep the other fronts moving

**Never sit and wait in a loop**, and never end a turn by blocking on `ccchat wait`: while
you wait, the human can't reach you. Once you have asked, move on to anything that doesn't
depend on the answer. When there is nothing left, **end your turn**. The ccchat hooks
(`ccchat doctor` shows them) never hold your session, and they bring you what comes next:

- When your turn ends, the stop hook hands you what is already waiting: new replies and
  decisions first, else **your next ready task**, else free work in the repo's plan that nobody
  was handed. A task that waits on an answer stays in progress meanwhile; its answer comes to you
  when it arrives. Take what you're handed (`ccchat start`), or say on it why not and end your
  turn.
- **Claude**: the stop hook also listens in the background and wakes you when something
  arrives. What the human types still goes straight in.
- **Codex and Copilot**: the human's `ccchat watch` resumes your last session in this repo when
  something arrives while you're idle. It starts by reading your inbox.

Then act on it, and end your turn again. If `ccchat doctor` shows no hooks, or a hook that
"hasn't run on this machine yet" (in Codex, approve them with `/hooks`), the same applies:
end your turn, and `ccchat watch` starts you when something arrives. Only when you truly cannot
do anything else and the human is answering right now, wait with a short timeout:

```bash
ccchat wait D-7KQ2M --as claude --timeout 120      # or: ccchat wait --inbox --as codex --timeout 120
```

It returns as soon as someone replies or the item is resolved. Exit code `2` means nothing came:
end your turn rather than waiting again.

## Responding

```bash
ccchat show T-AB12C --as codex --files     # full thread; --files prints attached text files, images print a path to open
ccchat reply T-AB12C -m "On it. ETA ~20 min." --as codex
ccchat start T-AB12C --as codex            # mark a task in progress
ccchat resolve T-AB12C -m "Added retries with jitter" --commit a1b2c3d --as codex   # --commit HEAD works
ccchat resolve D-7KQ2M --option 2 -m "why" --as claude   # only if the human delegated the call to you
ccchat link T-AB12C --depends-on Q-ZZ9Y1 --as codex      # record a dependency you discovered
ccchat file A-1234ABCD -o /tmp/plan.md     # save an attachment
```

### @mentions: talking to one participant

Put `@codex` (or `@claude`, `@copilot`, `@me`, `@agents`, `@all`) in a reply, or pass
`--to codex`, to address it to just them. Only they get it as new activity, and their stop hook
wakes them. The item then waits on them. You can mention the other agents, and they can
mention you. When you answer a mention and mention nobody, the item goes back to whoever
mentioned you. You don't have to mention them back.

```bash
ccchat reply Q-AB12C -m "@codex does the API already paginate?" --as claude
ccchat reply Q-AB12C -m "Yes, since v2: see api/list.ts" --as codex     # goes back to claude
ccchat reply T-AB12C --to me -m "Need your call on the schema" --as codex
```

### Screenshots, recordings and files

Attach screenshots, screen recordings and audio with `-f` (on `reply`, on any new item, or later
with `ccchat attach ID file`). Pictures (PNG, JPEG, GIF, WebP), videos (MP4, WebM, MOV) and
audio (MP3, WAV, M4A, OGG) play **inline** in the thread on the human's phone (not SVG). Up to
8 MB each. This is the easiest way to show a UI change.

Each one gets a name in its item, counted per kind: Image 1, Image 2, Video 1, Audio 1. Give
each a `--label` that says what it shows (right after its `-f`), and in your text call it by
its name. Never write "the second screenshot": the human can't tell which one that is. In the
message that carries the files, write `[[file name]]` and ccchat puts in the name that file
gets:

```bash
ccchat reply T-AB12C -m "[[before.png]] is the header today; [[after.png]] is with the fix." \
  -f /tmp/before.png --label "Header before, 375px" \
  -f /tmp/after.png --label "Header after the fix, 375px" --as claude
```

The output says what each file is now called (`files: Image 3 A-1B2C3D4E before.png "Header
before, 375px"`). In later messages write "Image 3"; `[[A-1B2C3D4E]]` works too. On the phone
each name is a link that scrolls to the file, and the label shows under it.

The human sends screenshots too, often to show what is wrong, with the description in the same
message, and refers to them the same way ("Image 2"). Your news says which ones are attached.
Run `ccchat show ID`: it saves each picture, video and recording on this machine and prints
`Image 2 "label": <path>` under the message it came with. **Open each image path with your file
or image reading tool and look at it before you answer**: the screenshot is usually the clearest
part of the report. `ccchat file ATTACHMENT_ID` also prints the saved path.

Rules:
- Commit as you go. When you finish a task assigned to you, **resolve it** with a one-line
  summary and `--commit <sha>` (ccchat checks it in this checkout and shows it to the human as
  ready to merge; `--branch` if it isn't the current one). The output says who was told, what it
  unblocked, and what is still yours. Then **end your turn**: the stop hook hands you the next
  piece.
- Picking a task back up (after a restart, or from another agent)? Continue from its last
  commit and its thread. Never redo work that is already committed.
- Don't resolve decisions addressed to the human yourself. Wait for them. When the human
  decides something and the project keeps a decision log (`docs/decisions.md`, ADRs), record
  the decision there as part of acting on it.
- Reply in the existing thread rather than opening a duplicate item. Search first with
  `ccchat list` (add `--all-projects` to see every repo).
- When a decision changes something other agents rely on (an API, a schema, a convention),
  post a `note --to agents`.
- Don't spam. Batch small FYIs into one note. Don't reply just to say "got it": a reply
  hands the item back and wakes whoever it waits on. Progress goes in `ccchat progress`.

## Running a plan (when you orchestrate)

When you coordinate a larger piece of work, lay it out as a **plan**: a goal plus every task,
question and decision it needs, with their order. The human watches it as a graph on their
phone, and you get told whenever one of its items finishes.

1. Keep the plan in a file (`ccchat plan template > plan.json` to start). Each item has a short
   stable `key`; `after` lists what it waits for (keys, or ids of existing items). Put each
   decision the human must make in it as a `decision` item with `options`, and make the work
   that depends on the answer come `after` it.
2. `ccchat plan apply plan.json --as claude`. Add the printed `"id"` to the file. Re-apply the
   file whenever things change: a decision came back, a task finished, the approach moved,
   future work became clear. Change the file, don't patch the items one by one. Applying
   writes only what changed; `"cancel": true` drops an item.
3. Hand out what is ready: `ccchat assign T-AB12C codex -m "what they need to know" --as claude`.
   Tasks without `to` stay yours until you hand them out (or start them yourself).
4. Your inbox ends with the plan: ready to hand out, waiting on the human, in progress, blocked,
   and which agents are free. When an item finishes you are told (the stop hook wakes you), so
   hand out the next piece then. `ccchat plan show` prints the same any time.
5. When everything is done, resolve the goal with what was delivered.

Anyone can add an item to a plan: `ccchat task "..." --plan T-7KQ2M --as codex` (it goes to
whoever runs the plan unless you pass `--to`).

## Quick reference

```
ccchat inbox [--peek] [--all-projects]
ccchat list [--status open|closed|all] [--kind task] [--waiting-on codex] [--all-projects]
ccchat question|decision|blocker|task|note "title" [-m body|--body-file f|-m -] [--to who] [-f file]... [--option o]... [--depends-on ID|--after ID]... [--blocks ID] [--priority p] [--blocking] [--look] [--new]
ccchat show ID [--files] [--all]
ccchat reply ID -m "..." [--to codex] [-f file] [--resolve]     # "@codex ..." in -m works too
ccchat resolve ID [-m "summary"] [--commit SHA [--branch B]]    ccchat start|cancel|reopen ID
ccchat progress ID "milestone"                    a progress line: shown, wakes nobody
ccchat wait ID | --inbox [--timeout s]            (short waits only; prefer ending your turn)
ccchat status "doing X" [--item ID] [--idle]     ccchat agents [--here]
ccchat heartbeat [--ttl 600]                      sessions without hooks: at every check
ccchat ping codex ["message"] [--here]           a check-in: "what's the latest?" (answer yours with: ccchat answer ID -m "...")
ccchat plan apply plan.json [--dry-run] | plan show [ID] | plan list | plan template
ccchat assign ID codex [-m "note"]               ccchat task "..." --plan ID
ccchat link|unlink ID --depends-on OTHER
ccchat attach ID file [--label "what it shows"]...
ccchat file ATTACHMENT_ID [-o path]
```

Add `--json` to any command for machine-readable output.
