#!/usr/bin/env node
// ccchat: a shared chat room + decision tracker for you and your coding agents.

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  KINDS, PRIORITIES, STATUSES, CLOSED, HUMAN, AGENTS, LIMITS,
  newItemId, newMessageId, newAttachmentId, normalizeId, makeEvent,
  filterItems, byImpact, age, statusLabel, parseMentions, agentNames, agentStatus, AGENT_STATE_LABELS,
  ownersOf, plansOf, planStatus, planTags, pingEvents, pingInfo, pingProject, pingHint,
  similarItems, ASK_KINDS, LOOK_TAG, mediaKind, numberMedia,
} from '../web/model.js';
import { planEvents, PlanError, PLAN_TEMPLATE } from './plan.js';
import { Store, homeDir } from './store.js';
import { loadConfig, readConfigFile, writeConfig, configPath, CONFIG_KEYS, sync, fetchAttachment, remoteHealth, subscribe } from './remote.js';
import { relevantEvents } from './activity.js';
import {
  HOOK_AGENTS, HOOK_KINDS, DEFAULT_LISTEN_SECONDS, LISTENS, adapterFor, parseHookInput, installHook, hookStatus,
} from './hooks.js';
import { presenceFile, writePresence, readPresence, clearPresence, listPresence, pidAlive, readLock, watchLockFile } from './presence.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

// ------------------------------------------------------------------ args

const ALIAS = { m: 'body', f: 'file', o: 'out', t: 'to', p: 'priority', h: 'help', j: 'json', a: 'as', caption: 'label' };
const MULTI = new Set(['file', 'option', 'depends-on', 'after', 'blocks', 'tag', 'to']);
const BOOL = new Set([
  'json', 'blocking', 'peek', 'all', 'all-projects', 'watch', 'global', 'no-sync', 'help', 'files',
  'inbox', 'resolve', 'quiet', 'force', 'version', 'mine', 'remove', 'dry-run', 'once', 'backlog', 'idle', 'here',
  'new', 'look', 'listen',
]);

export function parseArgs(argv) {
  const pos = [];
  const flags = {};
  // --label names the file given just before it: -f a.png --label "Before" -f b.png --label "After"
  // (for `attach ID a.png --label "..."`, the path just before it). Kept by position in
  // flags.fileLabels (for -f) and flags.posLabels (for paths given as arguments).
  let lastFile = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      pos.push(...argv.slice(i + 1));
      break;
    }
    const long = a.startsWith('--') && a.length > 2;
    const short = /^-[a-zA-Z]$/.test(a);
    if (!long && !short) {
      pos.push(a);
      lastFile = ['posLabels', pos.length - 1];
      continue;
    }
    let [k, v] = long ? a.slice(2).split(/=(.*)/s) : [a.slice(1)];
    k = ALIAS[k] || k;
    if (BOOL.has(k) && v === undefined) {
      flags[k] = true;
      continue;
    }
    if (v === undefined) {
      v = argv[++i];
      if (v === undefined) throw new UsageError(`--${k} needs a value`);
    }
    if (k === 'label') {
      if (!lastFile) throw new UsageError('--label goes right after the file it names: -f shot.png --label "Header at 375px"');
      const [where, n] = lastFile;
      (flags[where] ||= [])[n] = v;
      continue;
    }
    if (MULTI.has(k)) (flags[k] ||= []).push(v);
    else flags[k] = v;
    if (k === 'file') lastFile = ['fileLabels', flags.file.length - 1];
  }
  return { pos, flags };
}

class UsageError extends Error {}

// Lists split on commas or spaces: PowerShell turns an unquoted claude,codex into an array, and npm's
// ccchat.ps1 shim hands that to node as one argument joined by spaces: "claude codex".
const splitList = (v) => (v || []).flatMap((x) => String(x).split(/[\s,]+/)).filter(Boolean);
const list = (v) => splitList(v).map((x) => x.toLowerCase());

// ------------------------------------------------------------------ context

function detectActor(flags) {
  if (flags.as) return String(flags.as).toLowerCase();
  const ai = (process.env.AI_AGENT || '').toLowerCase();
  if (process.env.CLAUDECODE || ai.includes('claude')) return 'claude';
  if (ai.includes('codex')) return 'codex';
  if (ai.includes('copilot')) return 'copilot';
  if (process.env.CCCHAT_AS) return process.env.CCCHAT_AS.toLowerCase();
  return null;
}

function requireActor(ctx) {
  if (!ctx.actor) {
    throw new UsageError(
      'who are you? pass --as claude | codex | copilot (agents) or --as me (you, the human). ' +
        'You can also set CCCHAT_AS in the agent\'s environment.',
    );
  }
  if (!/^[a-z0-9][a-z0-9_.-]{0,31}$/.test(ctx.actor)) throw new UsageError(`bad --as name "${ctx.actor}"`);
  return ctx.actor;
}

const git = (cwd, ...args) => {
  try {
    return execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).toString().trim();
  } catch {
    return '';
  }
};

/** "owner/repo" from the origin remote, e.g. git@github.com:me/app.git or https://host/me/app */
export function repoFromRemote(url) {
  const m = String(url).trim().replace(/\/+$/, '').replace(/\.git$/, '').match(/[:/]([^/:]+\/[^/:]+)$/);
  return m ? m[1] : '';
}

/**
 * Which repo is this? Agents often run in different repos (and worktrees) at the same
 * time, so every item is stamped with project (owner/repo from origin, else the folder
 * name), branch and worktree folder.
 */
function detectRepo(flags, cfg, cwd = process.cwd()) {
  const top = git(cwd, 'rev-parse', '--show-toplevel');
  const branch = top ? git(cwd, 'rev-parse', '--abbrev-ref', 'HEAD') : '';
  let project = flags.project || cfg.project;
  const fromGit = !project && !!top;
  if (fromGit) {
    // use the main checkout's name for worktrees so they share a project
    const common = git(cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir');
    const mainTop = common && path.basename(common) === '.git' ? path.dirname(common) : top;
    project = repoFromRemote(git(cwd, 'remote', 'get-url', 'origin')) || path.basename(mainTop);
  }
  project ||= path.basename(cwd);
  return {
    project,
    branch: branch && branch !== 'HEAD' ? branch : '',
    worktree: top ? path.basename(top) : '',
    top: top ? path.resolve(top) : '',
    fromGit, // false when --project / config / env chose the project: then `top` may be some other repo
  };
}

const VALID_ACTOR = /^[a-z0-9][a-z0-9_.-]{0,31}$/;

/** Remember where this project lives on this machine (local table, never synced), for `ccchat watch`. */
function recordRepo(store, repo, actor, sessionId = null) {
  if (!actor || actor === HUMAN || !VALID_ACTOR.test(actor) || !repo.fromGit || !repo.top) return;
  try {
    store.touchRepo({ project: repo.project, actor, path: repo.top, sessionId, dispatched: !!process.env.CCCHAT_DISPATCHED });
  } catch {}
}

// ------------------------------------------------------------------ output

// Off for pipes and NO_COLOR, and switched off by `hook stop`, whose text ends up in a JSON reason.
let colorOn = !!process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code) => (s) => (colorOn ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const bold = c(1), dim = c(2), red = c(31), green = c(32), yellow = c(33), cyan = c(36), magenta = c(35);

function print(ctx, json, text) {
  if (ctx.flags.json) process.stdout.write(JSON.stringify(json, null, 2) + '\n');
  else if (text != null) process.stdout.write(text.endsWith('\n') ? text : text + '\n');
}

function itemJson(item) {
  const { messages, attachments, ...rest } = item;
  return { ...rest, message_count: messages.length, attachments: attachments.map(fileJson) };
}

function fmtSize(n) {
  return n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`;
}

function statusColor(item) {
  const s = statusLabel(item);
  if (item.status === 'resolved') return green(s);
  if (item.status === 'cancelled') return dim(s);
  if (item.is_blocked) return red(s);
  if (item.status === 'in_progress') return cyan(s);
  return yellow(s);
}

function line(item, state) {
  const to = item.to.length ? item.to.join(',') : '—';
  const bits = [];
  if (item.closed) return `${bold(item.id)}  ${KINDS[item.kind].label.padEnd(8)} ${statusColor(item).padEnd(colorOn ? 20 : 11)} ${item.from} → ${to}  ${item.title}${item.resolution ? dim('  → ' + item.resolution.slice(0, 80)) : ''}  ${dim(age(item.last_activity))}`;
  if (item.priority !== 'normal') bits.push(item.priority === 'urgent' || item.priority === 'high' ? red(item.priority) : dim(item.priority));
  if (item.blocking) bits.push(red('blocking'));
  if (item.unblocks) bits.push(magenta(`unblocks ${item.unblocks}`));
  if (item.is_blocked) bits.push(red(`blocked by ${item.blocked_by.join(',')}`));
  if (item.messages.length) bits.push(dim(`${item.messages.length} msg`));
  if (item.waiting_on.length) bits.push(`waiting on ${item.waiting_on.join(',')}`);
  return `${bold(item.id)}  ${KINDS[item.kind].label.padEnd(8)} ${statusColor(item).padEnd(colorOn ? 20 : 11)} ${item.from} → ${to}  ${item.title}${bits.length ? '  ' + dim('(') + bits.join(dim(', ')) + dim(')') : ''}  ${dim(age(item.last_activity))}`;
}

function indent(text, pad = '    ') {
  return String(text).split('\n').map((l) => pad + l).join('\n');
}

// ------------------------------------------------------------------ helpers

function getItem(state, id) {
  const nid = normalizeId(id);
  const item = state.items.get(nid);
  if (!item) throw new UsageError(`no item ${nid}. Try: ccchat list --all-projects`);
  return item;
}

const MIME = {
  '.md': 'text/markdown', '.markdown': 'text/markdown', '.txt': 'text/plain', '.json': 'application/json',
  '.js': 'text/javascript', '.mjs': 'text/javascript', '.ts': 'text/x-typescript', '.tsx': 'text/x-typescript',
  '.py': 'text/x-python', '.html': 'text/html', '.css': 'text/css', '.csv': 'text/csv', '.yaml': 'text/yaml',
  '.yml': 'text/yaml', '.toml': 'text/plain', '.diff': 'text/x-diff', '.patch': 'text/x-diff', '.log': 'text/plain',
  '.sql': 'text/x-sql', '.sh': 'text/x-sh', '.go': 'text/x-go', '.rs': 'text/x-rust', '.java': 'text/x-java',
  '.cs': 'text/x-csharp', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.pdf': 'application/pdf',
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.ogv': 'video/ogg',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.wav': 'audio/wav', '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg', '.opus': 'audio/ogg', '.flac': 'audio/flac',
};
export const mimeFor = (name) => MIME[path.extname(name).toLowerCase()] || 'application/octet-stream';

function readBody(flags) {
  if (flags['body-file']) return fs.readFileSync(flags['body-file'], 'utf8');
  if (flags.body === '-') return fs.readFileSync(0, 'utf8');
  return flags.body ?? '';
}

/** Read --file arguments into attachment rows + events. */
/**
 * The files a command attaches, each with its --label: [{ path, label }]. `extra` are paths
 * given as arguments (`attach ID a.png b.png`), starting at argument `from`.
 */
function fileArgs(ctx, extra = [], from = 0) {
  const f = ctx.flags;
  const posLabels = f.posLabels || [];
  const files = [
    ...extra.map((p, i) => ({ path: p, label: posLabels[from + i] })),
    ...(f.file || []).map((p, i) => ({ path: p, label: f.fileLabels?.[i] })),
  ];
  // a label after something that isn't a file here would be lost: say so instead
  if (posLabels.some((l, i) => l != null && (i < from || i >= from + extra.length))) {
    throw new UsageError('--label goes right after the file it names: -f shot.png --label "Header at 375px"');
  }
  for (const x of files) {
    if (x.label != null && x.label.trim().length > LIMITS.label) throw new UsageError(`--label "${x.label.slice(0, 40)}…" is too long (max ${LIMITS.label} chars)`);
  }
  return files;
}

function attachFiles(ctx, itemId, messageId, files, tsBase) {
  const events = [];
  let i = 0;
  for (const x of files || []) {
    const f = typeof x === 'string' ? x : x.path;
    const label = typeof x === 'string' ? '' : (x.label || '').trim();
    const content = fs.readFileSync(f);
    if (content.length > LIMITS.attachment) throw new UsageError(`${f} is ${fmtSize(content.length)}; the limit is ${fmtSize(LIMITS.attachment)}`);
    const id = newAttachmentId();
    const name = path.basename(f);
    const mime = mimeFor(name);
    ctx.store.putAttachment({ id, item_id: itemId, name, mime, size: content.length, content });
    events.push(makeEvent(ctx.actor, 'attachment.add', { id, item_id: itemId, message_id: messageId, name, mime, size: content.length, ...(label ? { label } : {}) }, tsBase + ++i));
    givenPath.set(events.at(-1), f);
  }
  return events;
}
// How the command named each attached file, for [[...]] references in its message. Kept off the
// event itself: a path on this machine has no place in the shared log.
const givenPath = new WeakMap();

/**
 * In a message that carries files, "[[before.png]]" becomes the name that file gets in the item
 * ("Image 4"), so the text can point at the right one before the numbers exist. "[[A-1B2C3D4E]]"
 * works for any file already in the item. Returns the body and the new files' names.
 */
function citeFiles(body, item, attEvents) {
  const fresh = attEvents.map((e) => ({ ...e.data, ts: e.ts, given: givenPath.get(e) || e.data.name }));
  const all = numberMedia([...(item?.attachments || []).map((a) => ({ ...a })), ...fresh]);
  const named = (a) => a.ref || a.name;
  const text = (body || '').replace(/\[\[([^\]\n]{1,300})\]\]/g, (m, inner) => {
    const key = inner.trim();
    if (/^A-[0-9A-Z]{4,}$/i.test(key)) {
      const a = all.find((x) => x.id === key.toUpperCase());
      if (!a) throw new UsageError(`${m}: no file ${key.toUpperCase()} in ${item?.id || 'this item'}`);
      return named(a);
    }
    const hits = fresh.filter((x) => x.given === key || path.resolve(x.given) === path.resolve(key));
    const byName = hits.length ? hits : fresh.filter((x) => x.name === path.basename(key));
    if (byName.length === 1) return named(all.find((x) => x.id === byName[0].id));
    if (byName.length > 1) throw new UsageError(`${m}: two files here are called ${path.basename(key)}; write the path as you gave it to -f`);
    // Not a file of this message: leave other [[...]] text alone, unless it looks like a file name.
    if (/\.\w{1,5}$/.test(key)) throw new UsageError(`${m} names no file attached with this message (${fresh.map((x) => x.given).join(', ') || 'none'})`);
    return m;
  });
  return { body: text, files: all.filter((a) => fresh.some((x) => x.id === a.id)) };
}

/** How a file is named for agents: Image 4 A-1B2C3D4E before.png "Before the fix". */
const fileTitle = (a) => `${a.ref ? a.ref + ' ' : ''}${a.id} ${a.name}${a.label ? ` "${a.label}"` : ''}`;
const fileJson = (a) => ({ id: a.id, name: a.name, mime: a.mime, size: a.size, ref: a.ref || null, label: a.label || null });
/** After posting: what the files are called now, so the agent can refer to them later. */
const filesLine = (files) => files.length ? dim('files: ') + files.map(fileTitle).join(dim(', ')) : '';

async function maybeSync(ctx, { quiet = true } = {}) {
  if (ctx.flags['no-sync'] || !ctx.cfg.remote || !ctx.cfg.autoSync) return null;
  try {
    return await sync(ctx.store, ctx.cfg, { timeoutMs: 6000 });
  } catch (err) {
    if (!quiet || !ctx.flags.json) process.stderr.write(dim(`(sync skipped: ${err.message})\n`));
    return null;
  }
}

async function commit(ctx, events) {
  // A run `ccchat watch` started: mark what it posts, so it is told apart from your own sessions.
  if (process.env.CCCHAT_DISPATCHED) {
    for (const e of events) if (e.type === 'item.create' || (e.type === 'message.add' && !e.data.system)) e.data.dispatched = true;
  }
  ctx.store.insertEvents(events);
  await maybeSync(ctx);
  return ctx.store.state();
}

/** A status line for `actor` in this repo (see agent.status in web/model.js), with its branch and last commit. */
function statusEvent(ctx, actor, data, ts = Date.now()) {
  const here = (!data.project || data.project === ctx.project) && ctx.repo?.fromGit && ctx.repo.top;
  const where = here ? { branch: ctx.repo.branch, commit: lastCommit(ctx.repo.top) } : {};
  const clean = Object.fromEntries(Object.entries({ project: ctx.project, ...where, ...data }).filter(([, v]) => v != null && v !== ''));
  return makeEvent(actor, 'agent.status', clean, ts);
}

/** This checkout's last commit: {sha, subject, ts}, or null. */
function lastCommit(top) {
  const out = git(top, 'log', '-1', '--format=%H%x1f%s%x1f%ct');
  if (!out) return null;
  const [sha, subject = '', ct] = out.split('\x1f');
  return /^[0-9a-f]{40,64}$/.test(sha) ? { sha, subject: subject.slice(0, 300), ts: Number(ct) * 1000 || null } : null;
}

/** The commit `ref` names in this checkout, for `resolve --commit`: {sha, branch, subject}. */
function commitInfo(ctx, ref, branch) {
  const top = ctx.repo.top;
  if (!top) throw new UsageError('--commit needs to run inside the git checkout that has the commit');
  const r = String(ref).trim();
  if (!r || r.startsWith('-') || !/^[\w./~^@{}-]+$/.test(r)) throw new UsageError(`--commit: "${r}" is not a commit`);
  const sha = git(top, 'rev-parse', '--verify', '--quiet', `${r}^{commit}`);
  if (!/^[0-9a-f]{40,64}$/.test(sha)) throw new UsageError(`--commit: no commit "${r}" in ${top}`);
  return { sha, branch: String(branch || ctx.repo.branch || '').slice(0, 200), subject: git(top, 'log', '-1', '--format=%s', sha).slice(0, 300) };
}

/** Push to the remote from a detached process, so a hook never makes the agent wait on the network. */
function syncInBackground(ctx) {
  if (ctx.flags['no-sync'] || !ctx.cfg.remote || !ctx.cfg.autoSync || !process.argv[1]) return;
  try {
    const child = spawn(process.execPath, [process.argv[1], 'sync', '--quiet'], { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => {});
    child.unref();
  } catch {}
}

function wouldCycle(state, from, to) {
  // adding from -> to (from depends on to) creates a cycle if `to` already depends on `from`
  const stack = [to];
  const seen = new Set();
  while (stack.length) {
    const id = stack.pop();
    if (id === from) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    stack.push(...(state.items.get(id)?.depends_on || []));
  }
  return false;
}

function nextSteps(item, actor) {
  const id = item.id;
  if (item.closed) return [`ccchat reopen ${id}`];
  const steps = [`ccchat reply ${id} -m "..."`];
  if (item.options.length) steps.push(`ccchat resolve ${id} --option <n> [-m "why"]`);
  else steps.push(`ccchat resolve ${id} -m "${item.kind === 'question' ? 'the answer' : item.kind === 'decision' ? 'what was decided' : 'summary'}"`);
  if (item.from === actor) steps.push(`ccchat wait ${id}`);
  return steps;
}

// ------------------------------------------------------------------ commands

const commands = {};

commands.new = async (ctx, kindArg, ...titleParts) => {
  const kind = kindArg && kindArg.toLowerCase();
  if (!KINDS[kind]) throw new UsageError(`usage: ccchat new <${Object.keys(KINDS).join('|')}> "title" [options]`);
  return createItem(ctx, kind, titleParts);
};
for (const k of Object.keys(KINDS)) commands[k] = (ctx, ...rest) => createItem(ctx, k, rest);
commands.ask = (ctx, ...rest) => createItem(ctx, 'question', rest);
commands.todo = (ctx, ...rest) => createItem(ctx, 'task', rest);

async function createItem(ctx, kind, titleParts) {
  const actor = requireActor(ctx);
  const { flags } = ctx;
  const title = (flags.title || titleParts.join(' ')).trim();
  if (!title) throw new UsageError(`usage: ccchat ${kind} "short title" [-m body | --body-file x.md] [--to me] [-f file]...`);
  let to = list(flags.to);
  const priority = flags.priority || 'normal';
  if (!PRIORITIES.includes(priority)) throw new UsageError(`--priority must be one of ${PRIORITIES.join(', ')}`);
  await maybeSync(ctx);
  const state = ctx.store.state();
  const plan = flags.plan ? getItem(state, flags.plan) : null;
  if (plan && !plan.is_plan) throw new UsageError(`${plan.id} is not a plan. See them with: ccchat plan list`);
  // A plan task nobody was named for goes to whoever runs the plan, to hand out.
  if (!to.length) to = plan && kind === 'task' ? (actor === plan.from ? [] : [plan.from]) : actor === HUMAN ? ['agents'] : [HUMAN];
  // --after ID queues it behind another item: the same as --depends-on
  const deps = splitList([...(flags['depends-on'] || []), ...(flags.after || [])]).map(normalizeId);
  for (const d of deps) getItem(state, d);
  const blocks = splitList(flags.blocks).map(normalizeId);
  for (const d of blocks) getItem(state, d);
  const tags = [...list(flags.tag), ...(plan ? planTags(plan.id) : [])];
  if (flags.look) {
    // A choice about how something looks is made from pictures, not from a description of them.
    if (!(flags.file || []).some((f) => mimeFor(f).startsWith('image/'))) {
      throw new UsageError('--look: a decision about how something looks needs a picture of each option. Add them with -f option-a.png -f option-b.png');
    }
    if (!tags.includes(LOOK_TAG)) tags.push(LOOK_TAG);
  }
  // Ask once: two agents asking the human the same thing costs the human twice.
  if (!flags.new && actor !== HUMAN && !plan && ASK_KINDS.includes(kind)) {
    const similar = similarItems(state, { project: ctx.project, title });
    if (similar.length) {
      throw new UsageError([
        `not created: ${similar.length === 1 ? 'an open item asks' : 'open items ask'} much the same in ${ctx.project}:`,
        ...similar.slice(0, 3).map(({ item: i }) => `  ${i.id} ${KINDS[i.kind].label.toLowerCase()} from ${i.from}: ${i.title}${i.waiting_on.length ? '  (waiting on ' + i.waiting_on.join(', ') + ')' : ''}`),
        `Add to it instead: ccchat reply ${similar[0].item.id} -m "..." --as ${actor}`,
        'If yours really is a different question, add --new.',
      ].join('\n'));
    }
  }
  const id = newItemId(kind);
  const ts = Date.now();
  const att = attachFiles(ctx, id, null, fileArgs(ctx), ts);
  const cited = citeFiles(readBody(flags), null, att);
  const events = [
    makeEvent(actor, 'item.create', {
      id, kind, title, body: cited.body, project: plan ? plan.project : ctx.project, branch: ctx.repo.branch, worktree: ctx.repo.worktree, to, priority,
      blocking: !!flags.blocking, options: flags.option || [], tags, depends_on: deps,
    }, ts),
    ...att,
    ...blocks.map((b, i) => makeEvent(actor, 'edge.add', { from: b, to: id, type: 'depends_on' }, ts + 100 + i)),
  ];
  // In a plan, the goal waits for the new item, unless another plan item already does.
  if (plan && !blocks.some((b) => state.items.get(b)?.plan === plan.id)) {
    events.push(makeEvent(actor, 'edge.add', { from: plan.id, to: id, type: 'depends_on' }, ts + 200));
    deps.filter((d) => plan.depends_on.includes(d)).forEach((d, i) => events.push(makeEvent(actor, 'edge.remove', { from: plan.id, to: d, type: 'depends_on' }, ts + 201 + i)));
  }
  const st = await commit(ctx, events);
  const item = st.items.get(id);
  const synced = ctx.cfg.remote ? (ctx.store.unpushedEvents(1).length ? ' (queued; will sync later)' : ' (synced)') : '';
  print(ctx, { ok: true, item: itemJson(item) }, [
    `${green('created')} ${bold(id)} ${KINDS[kind].label.toLowerCase()} → ${to.join(', ') || (plan ? 'you, to hand out' : '—')}${plan ? ` in plan ${plan.id}` : ''}${synced}`,
    filesLine(item.attachments),
    item.waiting_on.length ? dim(`waiting on: ${item.waiting_on.join(', ')}`) : '',
    actor !== HUMAN && to.includes(HUMAN) ? dim(`To block until answered: ccchat wait ${id} --as ${actor}`) : '',
  ].filter(Boolean).join('\n'));
}

commands.reply = async (ctx, id, ...rest) => {
  const actor = requireActor(ctx);
  if (!id) throw new UsageError('usage: ccchat reply <id> -m "message" [-f file] [--resolve]');
  await maybeSync(ctx);
  const state0 = ctx.store.state();
  const item = getItem(state0, id);
  let body = (readBody(ctx.flags) || rest.join(' ')).trim();
  if (!body && !ctx.flags.file) throw new UsageError('reply needs a message: -m "..." or --body-file path');
  // --to codex on a reply = "@codex …": only codex hears about it, and the item waits on codex.
  const to = list(ctx.flags.to);
  if (to.length) {
    const known = new Set([...state0.actors, 'all', 'agents']);
    for (const a of to) if (!known.has(a)) throw new UsageError(`--to ${a}: nobody called "${a}" has used ccchat yet (known: ${[...state0.actors].join(', ')})`);
    const already = parseMentions(body, state0.actors);
    const add = to.filter((a) => !already.includes(a));
    if (add.length) body = `${add.map((a) => '@' + a).join(' ')} ${body}`.trim();
  }
  const mid = newMessageId();
  const ts = Date.now();
  const att = attachFiles(ctx, item.id, mid, fileArgs(ctx), ts);
  body = citeFiles(body, item, att).body;
  const events = [makeEvent(actor, 'message.add', { id: mid, item_id: item.id, body, attachments: att.map((e) => e.data.id) }, ts), ...att];
  if (ctx.flags.resolve) events.push(makeEvent(actor, 'item.update', { id: item.id, set: { status: 'resolved', resolution: body } }, ts + 50));
  else if (ctx.flags.status) events.push(makeEvent(actor, 'item.update', { id: item.id, set: { status: ctx.flags.status } }, ts + 50));
  const st = await commit(ctx, events);
  const it = st.items.get(item.id);
  const mentions = st.messages.get(mid)?.mentions || [];
  const sent = att.map((e) => st.attachments.get(e.data.id)).filter(Boolean);
  print(ctx, { ok: true, message_id: mid, mentions, item: itemJson(it), files: sent.map(fileJson) },
    `${green('replied')} on ${bold(it.id)}${ctx.flags.resolve ? ' and resolved it' : ''}${mentions.length ? ` (only for ${mentions.join(', ')})` : ''}. ${it.waiting_on.length ? dim('waiting on: ' + it.waiting_on.join(', ')) : ''}${sent.length ? '\n' + filesLine(sent) : ''}`);
};
commands.comment = commands.reply;
commands.say = commands.reply;

async function setFields(ctx, id, set, verb, { extra = () => [], after = null } = {}) {
  const actor = requireActor(ctx);
  if (!id) throw new UsageError(`usage: ccchat ${verb} <id>`);
  await maybeSync(ctx);
  const item = getItem(ctx.store.state(), id);
  const ts = Date.now();
  const events = [];
  const body = readBody(ctx.flags);
  if (body && verb !== 'resolve') events.push(makeEvent(actor, 'message.add', { id: newMessageId(), item_id: item.id, body }, ts));
  events.push(makeEvent(actor, 'item.update', { id: item.id, set }, ts + 1));
  events.push(...extra(item, ts + 2));
  const st = await commit(ctx, events);
  const it = st.items.get(item.id);
  const more = after?.(it, st);
  print(ctx, { ok: true, item: itemJson(it), ...more?.json },
    [verb === 'assign'
      ? `${bold(it.id)} handed to ${bold(it.to.join(', '))} ${dim('(' + statusLabel(it) + ')')}`
      : `${bold(it.id)} → ${statusColor(it)}${it.resolution ? ': ' + it.resolution : ''}`, ...(more?.lines || [])].join('\n'));
  return it;
}

/** Finishing the item an agent's status names: its line says so, instead of naming a closed item. */
function finishedStatus(ctx, item, ts) {
  if (!ctx.actor || ctx.actor === HUMAN) return [];
  const cur = ctx.store.state().presence.find((p) => p.actor === ctx.actor && p.project === item.project);
  if (!cur || cur.item_id !== item.id) return [];
  const text = `Finished ${item.id}: ${item.title}`.slice(0, LIMITS.status);
  return [statusEvent(ctx, ctx.actor, { project: item.project, state: 'working', text, via: 'cli' }, ts)];
}

/**
 * What an agent that just finished something should know: who heard about it, what it unblocked,
 * and what is still theirs here (or that nothing is, so it can wait for the next piece).
 */
function finishedNote(ctx, it, st) {
  const actor = ctx.actor;
  if (!actor || actor === HUMAN || it.status !== 'resolved') return null;
  const mine = [...st.items.values()]
    .filter((i) => !i.closed && i.kind === 'task' && !i.is_plan && i.project === it.project && ownersOf(i, st.actors).includes(actor))
    .sort(byImpact);
  const unblocked = it.dependents.map((d) => st.items.get(d)).filter((i) => i && !i.closed && !i.is_blocked && !i.is_plan);
  const told = [...new Set([it.from, it.plan_owner, ...unblocked.flatMap((i) => ownersOf(i, st.actors))])]
    .filter((a) => a && a !== actor)
    .map((a) => (a === HUMAN ? 'the human' : a));
  const lines = [];
  if (told.length) lines.push(dim(`${told.join(', ')} will see that it's done.`));
  for (const i of unblocked) lines.push(`${green('unblocked')} ${bold(i.id)} ${i.title} ${dim('→ ' + ownersOf(i, st.actors).join(', '))}`);
  if (mine.length) {
    lines.push(`${bold('Still yours')} in ${it.project}:`);
    for (const i of mine.slice(0, 5)) lines.push(`  ${bold(i.id)} ${i.title}${i.status === 'in_progress' ? dim(' (in progress)') : i.is_blocked ? dim(` (blocked by ${i.blocked_by.join(',')})`) : ''}`);
    if (mine.length > 5) lines.push(dim(`  +${mine.length - 5} more: ccchat agents --here`));
  }
  const lead = it.plan_owner && it.plan_owner !== actor ? ` ${it.plan_owner} runs this plan and hands out the next piece.` : '';
  const nxt = mine.find((i) => i.status !== 'in_progress' && !i.is_blocked);
  if (nxt) lines.push(dim(`next: ccchat start ${nxt.id} --as ${actor}`));
  else if (!mine.some((i) => i.status === 'in_progress')) {
    lines.push(mine.length ? `None of it can start yet.${lead}` : `Nothing else is assigned to you in ${it.project}.${lead}`);
    lines.push(dim("Don't wait for more: end your turn. Your stop hook hands you what comes next (news, your next ready task, or free work in a plan)."));
  }
  return {
    json: { next: { yours: mine.map((i) => i.id), unblocked: unblocked.map((i) => i.id), told: told } },
    lines,
  };
}

commands.resolve = async (ctx, id, ...rest) => {
  if (!id) throw new UsageError('usage: ccchat resolve <id> [-m "resolution"] [--option N] [--commit SHA [--branch B]]');
  const state = ctx.store.state();
  const item = getItem(state, id);
  let resolution = (readBody(ctx.flags) || rest.join(' ')).trim();
  const set = { status: 'resolved' };
  if (ctx.flags.option != null) {
    const raw = [].concat(ctx.flags.option)[0];
    const n = Number(raw);
    const opt = Number.isInteger(n) && n >= 1 && n <= item.options.length ? item.options[n - 1] : item.options.find((o) => o.toLowerCase() === String(raw).toLowerCase());
    if (!opt) throw new UsageError(`${item.id} options are: ${item.options.map((o, i) => `${i + 1}) ${o}`).join('  ') || '(none)'}`);
    set.chosen_option = opt;
    resolution = resolution ? `${opt} — ${resolution}` : opt;
  }
  set.resolution = resolution || KINDS[item.kind].done;
  // --commit SHA: the commit that did it, checked in this checkout. The phone shows it as ready to merge.
  const done = ctx.flags.commit != null ? commitInfo(ctx, ctx.flags.commit, ctx.flags.branch) : null;
  const where = done ? `commit ${done.sha.slice(0, 9)}${done.branch ? ' on ' + done.branch : ''}` : '';
  if (done) set.resolution += ` (${where})`;
  return setFields(ctx, id, set, 'resolve', {
    extra: (it, ts) => [
      ...finishedStatus(ctx, it, ts),
      ...(done ? [makeEvent(ctx.actor, 'message.add', { id: newMessageId(), item_id: it.id, body: `✓ ${where}: ${done.subject}`, system: true, quiet: true, commit: done }, ts + 1)] : []),
    ],
    after: (it, st) => finishedNote(ctx, it, st),
  });
};
commands.answer = commands.resolve;
commands.done = commands.resolve;
commands.decide = commands.resolve;
commands.cancel = (ctx, id) => setFields(ctx, id, { status: 'cancelled' }, 'cancel');
commands.reopen = (ctx, id) => setFields(ctx, id, { status: 'open', resolution: null, chosen_option: null }, 'reopen');
// An agent starting something is also what it is working on now (its status line).
commands.start = (ctx, id) =>
  setFields(ctx, id, { status: 'in_progress' }, 'start', {
    extra: (item, ts) => (ctx.actor === HUMAN ? [] : [statusEvent(ctx, ctx.actor, { project: item.project, state: 'working', item_id: item.id, via: 'cli' }, ts)]),
  });
// Hand an item to someone: `ccchat assign T-AB12C codex -m "Schema is in docs/schema.md"`.
commands.assign = (ctx, id, ...who) => {
  const to = list([...who, ...(ctx.flags.to || [])]);
  if (!id || !to.length) throw new UsageError('usage: ccchat assign <id> <agent>[,<agent>] [-m "note for them"]');
  for (const a of to) if (!VALID_ACTOR.test(a)) throw new UsageError(`"${a}" is not a name to assign to`);
  return setFields(ctx, id, { to }, 'assign');
};
commands.hand = commands.assign;

commands.set = async (ctx, id) => {
  const set = {};
  const f = ctx.flags;
  if (f.status) { if (!STATUSES.includes(f.status)) throw new UsageError(`--status: ${STATUSES.join('|')}`); set.status = f.status; }
  if (f.priority) { if (!PRIORITIES.includes(f.priority)) throw new UsageError(`--priority: ${PRIORITIES.join('|')}`); set.priority = f.priority; }
  if (f.to) set.to = list(f.to);
  if (f.title) set.title = f.title;
  if (f['new-project']) set.project = f['new-project'];
  if (f.option) set.options = f.option;
  if (f.blocking !== undefined) set.blocking = !!f.blocking;
  if (!Object.keys(set).length) throw new UsageError('usage: ccchat set <id> [--status s] [--priority p] [--to a,b] [--title t] [--option o]... [--blocking]');
  return setFields(ctx, id, set, 'set');
};

commands.link = async (ctx, id, maybeDep) => {
  const actor = requireActor(ctx);
  await maybeSync(ctx);
  const state = ctx.store.state();
  const item = getItem(state, id || '');
  const deps = splitList([...(ctx.flags['depends-on'] || []), ...(maybeDep ? [maybeDep] : [])]).map((d) => getItem(state, d).id);
  const blocks = splitList(ctx.flags.blocks).map((d) => getItem(state, d).id);
  const pairs = [...deps.map((d) => [item.id, d]), ...blocks.map((b) => [b, item.id])];
  if (!pairs.length) throw new UsageError('usage: ccchat link <id> --depends-on <other>   (or --blocks <other>)');
  for (const [a, b] of pairs) if (wouldCycle(state, a, b)) throw new UsageError(`linking ${a} → ${b} would create a dependency cycle`);
  const ts = Date.now();
  const unlink = ctx.command === 'unlink';
  await commit(ctx, pairs.map(([from, to], i) => makeEvent(actor, unlink ? 'edge.remove' : 'edge.add', { from, to, type: 'depends_on' }, ts + i)));
  print(ctx, { ok: true, pairs }, pairs.map(([a, b]) => `${unlink ? 'unlinked' : 'linked'}: ${bold(a)} ${unlink ? 'no longer depends' : 'depends'} on ${bold(b)}`).join('\n'));
};
commands.unlink = commands.link;

commands.attach = async (ctx, id, ...files) => {
  const actor = requireActor(ctx);
  await maybeSync(ctx);
  const item = getItem(ctx.store.state(), id || '');
  // files given as arguments start after the command and the item id
  const all = fileArgs(ctx, files, 2);
  if (!all.length) throw new UsageError('usage: ccchat attach <id> <file> [--label "what it shows"]...');
  const mid = newMessageId();
  const ts = Date.now();
  const att = attachFiles(ctx, item.id, mid, all, ts);
  const cited = citeFiles(readBody(ctx.flags), item, att);
  const body = cited.body || `Attached ${cited.files.map((a) => a.ref ? `${a.ref} (${a.label || a.name})` : a.name).join(', ')}`;
  const st = await commit(ctx, [makeEvent(actor, 'message.add', { id: mid, item_id: item.id, body, attachments: att.map((e) => e.data.id) }, ts), ...att]);
  const sent = att.map((e) => st.attachments.get(e.data.id)).filter(Boolean);
  print(ctx, { ok: true, attachments: sent.map(fileJson) }, sent.map((a) => `attached ${fileTitle(a)}`).join('\n'));
};

commands.file = async (ctx, id) => {
  if (!id) throw new UsageError('usage: ccchat file <attachment-id> [-o path]');
  const aid = normalizeId(id);
  let meta = ctx.store.state().attachments.get(aid);
  if (!meta && !ctx.store.getAttachment(aid)?.content) {
    await maybeSync(ctx);
    meta = ctx.store.state().attachments.get(aid);
    if (!meta) throw new UsageError(`no attachment ${aid}`);
  }
  // A picture, video or recording printed to a terminal is noise: save it and give the path instead.
  if (!ctx.flags.out && meta && isMediaMeta(meta)) {
    const file = await savedMedia(ctx, meta, { strict: true });
    return print(ctx, { ok: true, path: file }, file);
  }
  const content = await attachmentContent(ctx, meta || { id: aid }, { strict: true });
  if (ctx.flags.out) {
    fs.writeFileSync(ctx.flags.out, content);
    print(ctx, { ok: true, path: ctx.flags.out }, `wrote ${ctx.flags.out} (${fmtSize(content.length)})`);
  } else process.stdout.write(content);
};

const isImageMeta = (a) => mediaKind(a?.mime) === 'image';
const isMediaMeta = (a) => !!mediaKind(a?.mime);

/**
 * An attachment's bytes: from this machine, else fetched from the remote and kept.
 * Returns null when they can't be had, or throws a UsageError saying why when `strict`.
 */
async function attachmentContent(ctx, a, { strict = false } = {}) {
  const row = ctx.store.getAttachment(a.id);
  if (row?.content) return row.content;
  if (!ctx.cfg.remote) {
    if (strict) throw new UsageError(`attachment ${a.id} content is not on this machine and no remote is configured`);
    return null;
  }
  try {
    const content = await fetchAttachment(ctx.store, ctx.cfg, a.id);
    ctx.store.putAttachment({ ...a, content }, { pushed: true });
    return ctx.store.getAttachment(a.id).content;
  } catch (err) {
    if (strict) throw err;
    return null;
  }
}

/**
 * Save an image, video or recording under ~/.ccchat/files and return its path, so an agent can
 * open it with its own tools. Null when the file isn't available (offline).
 */
async function savedMedia(ctx, a, opts) {
  const file = path.join(ctx.store.dir, 'files', `${a.id}-${a.name.replace(/[^\w.-]+/g, '_').slice(-100)}`);
  if (fs.existsSync(file) && fs.statSync(file).size === a.size) return file;
  const content = await attachmentContent(ctx, a, opts);
  if (!content) return null;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

async function loadAttachmentText(ctx, a) {
  if (!/^(text\/|application\/json)/.test(a.mime) && !/\.(md|txt|json|ya?ml|toml|csv|diff|patch|log)$/i.test(a.name)) return null;
  const content = await attachmentContent(ctx, a);
  return content ? content.toString('utf8') : null;
}

/** After a message in the news: the files it came with, by name ("Image 3") and label. */
function filesNote(ids, state) {
  const files = ids.map((id) => state.attachments.get(id) || { id, name: '' });
  return dim(`  [files: ${files.map(fileTitle).join(', ')}]`);
}
/** Pictures, videos and recordings among one item's news, sent with a message or on their own. */
const mediaIn = (events, state) => events.flatMap((e) =>
  e.type === 'message.add' ? (e.data.attachments || []).map((id) => state.attachments.get(id))
    : e.type === 'attachment.add' ? [state.attachments.get(e.data.id)] : []).filter(isMediaMeta);
/** Said once under an item's news: a screenshot is often the clearest part of a report. */
function imageNudge(events, state, itemId) {
  const media = mediaIn(events, state);
  if (!media.length) return [];
  const refs = media.map((a) => a.ref);
  const names = refs.length === 1 ? refs[0] : `${refs.slice(0, -1).join(', ')} and ${refs.at(-1)}`;
  const it = media.length === 1 ? 'it' : 'them';
  return [yellow(`  ${names} ${media.length === 1 ? 'is' : 'are'} attached. Look at ${it} before you answer: ccchat show ${itemId} saves ${it} and prints the path${media.length === 1 ? '' : 's'}. Refer to ${it} by name (${refs[0]}).`)];
}

commands.show = async (ctx, id) => {
  if (!id) throw new UsageError('usage: ccchat show <id> [--files]');
  await maybeSync(ctx);
  const state = ctx.store.state();
  const item = getItem(state, id);
  // Pictures, videos and recordings are saved on this machine so an agent can open them: a
  // screenshot of what is wrong says more than the text around it.
  const saved = {};
  for (const a of item.attachments.filter(isMediaMeta)) saved[a.id] = await savedMedia(ctx, a);
  if (ctx.flags.json) {
    const files = {};
    if (ctx.flags.files) for (const a of item.attachments) files[a.id] = await loadAttachmentText(ctx, a);
    const media = Object.fromEntries(item.attachments.filter(isMediaMeta).map((a) => [a.id, { ...fileJson(a), path: saved[a.id] }]));
    const images = Object.fromEntries(item.attachments.filter(isImageMeta).map((a) => [a.id, saved[a.id]]));
    return print(ctx, { item: itemJson(item), messages: item.messages, files, media, images });
  }
  const mediaLines = (ids) => ids.map((aid) => state.attachments.get(aid)).filter((a) => a && a.id in saved).map((a) =>
    saved[a.id] ? `  ${bold(a.ref)}${a.label ? ` "${a.label}"` : ''}: ${saved[a.id]}` : dim(`  ${a.ref} isn't on this machine yet (offline?): ccchat file ${a.id}`));
  const out = [];
  const k = KINDS[item.kind];
  out.push(`${bold(item.id)} · ${k.label} · ${statusColor(item)} · ${item.priority}${item.blocking ? ' · ' + red('blocking') : ''} · ${cyan(item.project)}${item.branch ? dim(' @ ' + item.branch) : ''}`);
  out.push(`${bold(item.title)}`);
  out.push(dim(`from ${item.from} to ${item.to.join(', ') || '—'} · opened ${age(item.created_at)} ago · last activity ${age(item.last_activity)} ago`));
  const ref = (rid) => { const it = state.items.get(rid); return `${rid} ${dim('(' + statusLabel(it) + ': ' + it.title.slice(0, 50) + ')')}`; };
  if (item.is_plan) out.push(`plan:       ${dim('ccchat plan show ' + item.id)}`);
  else if (item.plan) out.push(`plan:       ${ref(item.plan)}${item.plan_key ? dim(' · key ' + item.plan_key) : ''}`);
  if (item.depends_on.length) out.push(`depends on: ${item.depends_on.map(ref).join(', ')}`);
  if (item.dependents.length) out.push(`blocks:     ${item.dependents.map(ref).join(', ')}`);
  if (item.options.length) out.push('options:\n' + item.options.map((o, i) => `   ${i + 1}) ${o}${item.chosen_option === o ? green('  ✓ chosen') : ''}`).join('\n'));
  if (item.attachments.length) out.push('files:\n' + item.attachments.map((a) => `   ${a.ref ? bold(a.ref.padEnd(9)) : ' '.repeat(9)} ${a.id}  ${a.name}  ${dim(fmtSize(a.size) + ' by ' + a.by)}${a.label ? `  "${a.label}"` : ''}`).join('\n'));
  if (item.tags.includes(LOOK_TAG)) out.push(`look:       ${dim('a choice about how something looks: open the pictures (ccchat file ID -o name.png)')}`);
  if (item.progress && !item.closed) out.push(`progress:   ${item.progress.text} ${dim('(' + item.progress.by + ', ' + age(item.progress.ts) + ' ago)')}`);
  if (item.commit) out.push(`commit:     ${bold(item.commit.sha.slice(0, 9))}${item.commit.branch ? ' on ' + item.commit.branch : ''}${item.commit.subject ? dim(' · ' + item.commit.subject) : ''}${item.status === 'resolved' ? green('  ready to merge') : ''}`);
  if (item.body) out.push('\n' + indent(item.body, '  '));
  // the item's own pictures (the ones no message carries) go under its body
  const bodyImages = mediaLines(item.attachments.filter((a) => !a.message_id || !state.messages.has(a.message_id)).map((a) => a.id));
  if (bodyImages.length) out.push((item.body ? '' : '\n') + bodyImages.join('\n'));
  if (ctx.flags.files) {
    for (const a of item.attachments) {
      const text = await loadAttachmentText(ctx, a);
      out.push(`\n${dim('──── file ' + a.id + ' ' + a.name + ' ────')}\n${text ?? dim('(binary; use: ccchat file ' + a.id + ' -o ' + a.name + ')')}`);
    }
  }
  if (item.messages.length) {
    out.push('\n' + dim('──── thread ────'));
    // Progress lines fold: the last three show, the rest are counted (--all shows every one).
    const progress = item.messages.filter((m) => m.progress);
    const shown = new Set(ctx.flags.all ? progress : progress.slice(-3));
    if (progress.length > shown.size) out.push(dim(`· ${progress.length - shown.size} earlier progress updates (ccchat show ${item.id} --all)`));
    for (const m of item.messages) {
      if (m.progress) {
        if (shown.has(m)) out.push(dim(`· progress from ${m.author}: ${m.body} (${age(m.ts)} ago)`));
        continue;
      }
      if (m.system) {
        out.push(dim(`· ${m.body} (${age(m.ts)} ago)`));
        continue;
      }
      const files = m.attachments.length ? dim(`  [files: ${m.attachments.map((aid) => { const a = state.attachments.get(aid); return a?.ref ? `${a.ref} ${aid}` : aid; }).join(', ')}]`) : '';
      const shots = mediaLines(m.attachments);
      out.push(`${bold(m.author)} ${dim(age(m.ts) + ' ago')}${m.dispatched ? dim(' · in a run ccchat watch started') : ''}${files}${m.body ? '\n' + indent(m.body, '  ') : ''}${shots.length ? '\n' + shots.join('\n') : ''}`);
    }
  }
  const pics = item.attachments.filter((a) => isImageMeta(a) && saved[a.id]);
  if (pics.length) out.push(yellow(`\nOpen each image path above to see the picture${pics.length === 1 ? '' : 's'}. Refer to them by name (${pics[0].ref}), not as "the first one".`));
  if (item.closed) out.push('\n' + green(`✓ ${statusLabel(item)} by ${item.resolved_by} ${age(item.resolved_at)} ago`) + (item.resolution ? `: ${item.resolution}` : ''));
  else out.push('\n' + (item.waiting_on.length ? `waiting on: ${bold(item.waiting_on.join(', '))}` : dim('not waiting on anyone')) + (item.is_blocked ? red(`  · blocked by ${item.blocked_by.join(', ')}`) : ''));
  if (!ctx.flags.files && item.attachments.some((a) => !isMediaMeta(a))) out.push(dim(`read files inline with: ccchat show ${item.id} --files`));
  out.push(dim('next: ' + nextSteps(item, ctx.actor).join('  |  ')));
  print(ctx, null, out.join('\n'));
};

commands.list = async (ctx) => {
  await maybeSync(ctx);
  const state = ctx.store.state();
  const f = ctx.flags;
  const project = f['all-projects'] ? '*' : ctx.project;
  const items = filterItems(state, {
    project,
    status: f.all ? 'all' : f.status || 'open',
    kind: f.kind,
    to: f.to ? list(f.to)[0] : undefined,
    from: f.from,
    waitingOn: f['waiting-on'] || (f.mine ? ctx.actor : undefined),
  }).sort(byImpact);
  print(ctx, { project, items: items.map(itemJson) },
    items.length ? items.map((i) => line(i, state)).join('\n') : dim(`nothing here (project ${project === '*' ? 'all' : project}${f['all-projects'] ? '' : '; try --all-projects'}).`));
};
commands.ls = commands.list;

function describeEvent(e, state) {
  const d = e.data;
  switch (e.type) {
    case 'item.create': return `${bold(e.actor)} opened ${KINDS[d.kind].label.toLowerCase()}${d.body ? ':\n' + indent(d.body, '    ') : ''}${d.options?.length ? '\n    options: ' + d.options.map((o, i) => `${i + 1}) ${o}`).join('  ') : ''}`;
    case 'message.add': return `${bold(e.actor)}: ${d.body.includes('\n') ? '\n' + indent(d.body, '    ') : d.body}${d.attachments?.length ? filesNote(d.attachments, state) : ''}`;
    case 'item.update': {
      const s = d.set;
      if (e._via) return green(`${e._via} was ${s.status} by ${e.actor}${s.resolution ? ': ' + s.resolution : ''}`);
      if (s.status && CLOSED.has(s.status)) return green(`${bold(e.actor)} marked it ${s.status}${s.resolution ? ': ' + s.resolution : ''}`);
      if (s.status === 'open' && 'resolution' in s) return `${bold(e.actor)} reopened it`;
      if (s.status === 'in_progress') return `${bold(e.actor)} started working on it`;
      if (s.to && Object.keys(s).length === 1) return `${bold(e.actor)} handed it to ${s.to.join(', ') || 'nobody yet'}`;
      return `${bold(e.actor)} updated ${Object.entries(s).map(([k, v]) => `${k}=${Array.isArray(v) ? v.join(',') : v}`).join(' ')}`;
    }
    case 'edge.add': return `${bold(e.actor)} linked ${d.from} → depends on ${d.to}`;
    case 'edge.remove': return `${bold(e.actor)} unlinked ${d.from} from ${d.to}`;
    case 'attachment.add': return `${bold(e.actor)} attached ${fileTitle(state.attachments.get(d.id) || d)} (${fmtSize(d.size)})`;
  }
  return e.type;
}

/**
 * Build the inbox for `actor` in `project` ('*' = every repo): new activity since the read
 * cursor plus everything waiting on them. Advances the cursor unless advance is false.
 */
function inboxReport(ctx, actor, project, { advance = true, via = 'ccchat inbox' } = {}) {
  const upTo = ctx.store.maxRowid();
  const state = ctx.store.state();
  const cursor = ctx.store.getCursor(actor, project);
  // Whoever runs a plan gets its next steps every time: what to hand out, who is free.
  const led = actor === HUMAN ? [] : plansOf(state, { project, owner: actor });
  const plans = led.map((p) => planReport(state, p.id, { viewer: actor, max: 4 }));
  // The plan section already lists its goal and the items nobody has been handed yet.
  const inPlan = (i) => led.some((p) => p.id === i.id || (p.id === i.plan && !i.to.length));
  const waiting = filterItems(state, { project, waitingOn: actor }).filter((i) => !inPlan(i)).sort(byImpact);
  const pinged = waiting.filter((i) => i.is_ping && pingInfo(i).agent === actor).sort((a, b) => pingInfo(b).askedAt - pingInfo(a).askedAt);
  const activity = relevantEvents(ctx.store, state, actor, cursor, { project, upTo });
  if (advance) ctx.store.setCursor(actor, upTo, project);
  // The pinger wants to know it got through: a receipt on each ping this shows for the first time.
  const receipts = advance && actor !== HUMAN ? pingReceipts(ctx, actor, pinged, via) : 0;
  const json = {
    actor, project,
    waiting_on_you: waiting.map(itemJson),
    pings: pinged.map((i) => ({ id: i.id, from: i.from, project: i.project, asked_at: pingInfo(i).askedAt, ask: pingInfo(i).ask })),
    new_activity: activity.map(({ item, events }) => ({ item: itemJson(item), events: events.map(({ _rowid, ...e }) => e) })),
    plans: plans.map((p) => p.json),
  };
  const out = [];
  out.push(bold(`Inbox for ${actor}`) + dim(` · project ${project === '*' ? 'all' : project}`));
  if (pinged.length) out.push('\n' + pingSection(pinged, actor));
  if (activity.length) {
    out.push('\n' + bold(`New since last check (${activity.reduce((n, a) => n + a.events.length, 0)})`));
    for (const { item, events } of activity) {
      out.push(`\n${bold(item.id)} ${item.title} ${dim('[' + statusLabel(item) + ']')}`);
      for (const e of events) out.push(indent(describeEvent(e, state), '  '));
      out.push(...imageNudge(events, state, item.id));
    }
  }
  const rest = waiting.filter((i) => !pinged.includes(i));
  out.push('\n' + bold(`Waiting on you (${rest.length})`));
  out.push(rest.length ? rest.map((i) => line(i, state)).join('\n') : dim('  nothing'));
  if (project !== '*') {
    const elsewhere = filterItems(state, { waitingOn: actor }).filter((i) => i.project !== project);
    if (elsewhere.length) {
      const per = {};
      for (const i of elsewhere) per[i.project] = (per[i.project] || 0) + 1;
      out.push(dim(`\nAlso waiting on you in other repos: ${Object.entries(per).map(([p, n]) => `${p} (${n})`).join(', ')}. See them with --all-projects.`));
    }
  }
  if (plans.length) {
    out.push('\n' + bold(plans.length === 1 ? 'Your plan' : `Your plans (${plans.length})`));
    for (const p of plans) out.push(p.text);
  }
  if (!activity.length && !waiting.length && !plans.length) out.push(dim('\nAll clear.'));
  else out.push(dim(`\nOpen any item with: ccchat show <id>${actor !== HUMAN ? ' --as ' + actor : ''}`));
  return { json, text: out.join('\n'), activity, waiting, receipts };
}

/** The top of an agent's inbox when someone pinged it: what they want and how to answer. */
function pingSection(pinged, actor) {
  const as = ` --as ${actor}`;
  const out = [yellow(bold(`Pinged (${pinged.length})`)) + dim(' · someone wants to know where you are; answer this first')];
  for (const i of pinged) {
    const p = pingInfo(i);
    const ask = (p.ask || '').trim();
    out.push(`  ${bold(i.id)} ${p.from === HUMAN ? 'the human' : p.from} pinged you ${age(p.askedAt)} ago${ask ? ':' : ''}`);
    if (ask) out.push(indent(ask.length > 600 ? ask.slice(0, 600) + '…' : ask, '      '));
  }
  const id = pinged[0].id;
  out.push(
    `  Answer in a few lines: what you are doing, what you finished, what is in your way.`,
    `    ccchat answer ${id} -m "..."${as}`,
    `  Waiting on a decision or an answer from the human? Don't just say so here: ask it as its own item, so it can be answered from the phone:`,
    `    ccchat decision "..." --option "A" --option "B" --blocking${as}    (or: ccchat question "..."${as})`,
    `  Then carry on with your work.`,
  );
  return out.join('\n');
}

/** "👀 codex saw this": once per ask, when a ping is first shown to its agent. Returns how many. */
function pingReceipts(ctx, actor, pinged, via) {
  const ts = Date.now();
  const events = pinged
    .filter((i) => !pingInfo(i).seenAt)
    .map((i, n) => makeEvent(actor, 'message.add', { id: newMessageId(), item_id: i.id, body: `👀 ${actor} has seen this (${via})`, system: true, seen: true, quiet: true }, ts + n));
  if (!events.length) return 0;
  try {
    ctx.store.insertEvents(events);
  } catch {
    return 0;
  }
  ctx.store._state = null;
  return events.length;
}

commands.inbox = async (ctx) => {
  const actor = requireActor(ctx);
  await maybeSync(ctx);
  const project = ctx.flags['all-projects'] ? '*' : ctx.project;
  const r = inboxReport(ctx, actor, project, { advance: !ctx.flags.peek });
  print(ctx, r.json, r.text);
  if (r.receipts) await maybeSync(ctx);
};

// ------------------------------------------------------------------ plans

const planItemJson = (i, st) => ({
  id: i.id, kind: i.kind, title: i.title, status: i.status, key: i.plan_key, owners: ownersOf(i, st.actors),
  waiting_on: i.waiting_on, unblocks: i.unblocks, blocked_by: i.blocked_by,
});

/** Where a plan stands, for `ccchat plan show` and its owner's inbox (`max` per group there). */
export function planReport(state, rootId, { viewer = null, max = Infinity, now = Date.now() } = {}) {
  const p = planStatus(state, rootId);
  if (!p) return null;
  const r = p.root;
  const isLead = viewer === p.lead;
  const groups = [
    ['hand_out', p.handOut, isLead ? 'Ready to hand out' : `Ready, for ${p.lead} to hand out`],
    ['needs_you', p.needsYou, viewer === HUMAN ? 'Waiting on you' : 'Waiting on the human'],
    ['queued', p.queued, 'Ready, handed out, not started'],
    ['doing', p.doing, 'In progress'],
    ['blocked', p.blocked, 'Blocked'],
  ];
  if (viewer === HUMAN) groups.unshift(groups.splice(1, 1)[0]);
  const meta = (key, i) => {
    const bits = [];
    if (key !== 'hand_out' && key !== 'needs_you') bits.push('→ ' + ownersOf(i, state.actors).join(','));
    if (key === 'doing') bits.push(age(i.updated_at, now));
    if (key === 'blocked') bits.push('after ' + i.blocked_by.join(','));
    const unblocks = i.unblocks - (i.plan ? 1 : 0); // not counting the goal itself
    if (unblocks > 0) bits.push(`unblocks ${unblocks}`);
    if (i.priority !== 'normal') bits.push(i.priority);
    if (i.plan_key) bits.push(`[${i.plan_key}]`);
    return bits.length ? '  ' + dim(bits.join(' · ')) : '';
  };
  const out = [`${bold(r.id)} ${r.title}  ${dim(`${p.lead} · ${p.done}/${p.total} done · ${r.project}${r.closed ? ' · ' + statusLabel(r) : ''}`)}`];
  for (const [key, items, label] of groups) {
    if (!items.length) continue;
    out.push(`  ${key === 'needs_you' ? yellow(label) : key === 'hand_out' && isLead ? green(label) : label} (${items.length})`);
    for (const i of items.slice(0, max)) out.push(`    ${bold(i.id)} ${i.title}${meta(key, i)}`);
    if (items.length > max) out.push(dim(`    +${items.length - max} more: ccchat plan show ${r.id}`));
  }
  if (!p.open.length) {
    out.push(p.total ? green('  Everything in it is done.') + (r.closed ? '' : dim(` Close it: ccchat resolve ${r.id} -m "what was delivered"`)) : dim('  No items yet. Lay them out with: ccchat plan apply plan.json'));
  }
  if (p.handOut.length || p.free.length) out.push(dim(`  free: ${p.free.length ? p.free.join(', ') : 'nobody (every agent has work it can do here)'}`));
  if (isLead && p.handOut.length && p.free.length) out.push(dim(`  next: ccchat assign ${p.handOut[0].id} ${p.free[0]} -m "..."`));
  return {
    json: {
      id: r.id, title: r.title, lead: p.lead, project: r.project, status: r.status, done: p.done, total: p.total, free: p.free,
      ...Object.fromEntries(groups.map(([key, items]) => [key, items.map((i) => planItemJson(i, state))])),
    },
    text: out.join('\n'),
  };
}

async function planApply(ctx, file) {
  const actor = requireActor(ctx);
  if (!file) throw new UsageError('usage: ccchat plan apply plan.json|- [--plan ID] [--dry-run]   (a starting point: ccchat plan template > plan.json)');
  if (file !== '-' && !fs.existsSync(file)) throw new UsageError(`no file ${file}`);
  const raw = fs.readFileSync(file === '-' ? 0 : file, 'utf8').replace(/^﻿/, '');
  let spec;
  try {
    spec = JSON.parse(raw);
  } catch (err) {
    throw new UsageError(`${file === '-' ? 'stdin' : file} is not valid JSON: ${err.message}`);
  }
  await maybeSync(ctx);
  const state = ctx.store.state();
  let r;
  try {
    r = planEvents(state, spec, { actor, project: ctx.project, branch: ctx.repo.branch, worktree: ctx.repo.worktree, planId: ctx.flags.plan });
  } catch (err) {
    if (err instanceof PlanError) throw new UsageError(`plan not applied: ${err.message}`);
    throw err;
  }
  const s = r.summary;
  const n = (k, one, many = one + 's') => (s[k].length ? `${s[k].length} ${s[k].length === 1 ? one : many}` : null);
  const changes = [
    n('created', 'new item'), n('updated', 'changed'), n('cancelled', 'dropped'), n('linked', 'new link'), n('unlinked', 'link removed', 'links removed'),
  ].filter(Boolean);
  if (r.created) changes[0] = `${s.created.length - 1} items`;
  const dry = !!ctx.flags['dry-run'];
  const st = dry || !r.events.length ? state : await commit(ctx, r.events);
  const head = !r.events.length
    ? `plan ${bold(r.rootId)} is already up to date`
    : `${dry ? yellow('dry run, nothing written: would have ') : ''}${r.created ? (dry ? 'created' : green('created')) + ` plan ${bold(r.rootId)}` : (dry ? 'updated' : green('updated')) + ` plan ${bold(r.rootId)}`}: ${changes.join(', ')}`;
  const lines = [head];
  if (s.untouched.length) lines.push(dim(`not in the file, left as they are: ${s.untouched.join(', ')}`));
  if (r.created && !dry && !spec.id) lines.push(dim(`tip: add "id": "${r.rootId}" to the file, so it still finds this plan if you change its title`));
  const rep = dry ? null : planReport(st, r.rootId, { viewer: actor });
  if (rep) lines.push('', rep.text);
  print(ctx, { ok: true, dry_run: dry, plan: r.rootId, created: r.created, changes: s, events: dry ? r.events : undefined, status: rep?.json }, lines.join('\n'));
}

function plansFor(ctx, state) {
  return plansOf(state, { project: ctx.flags['all-projects'] ? '*' : ctx.project });
}

commands.plan = async (ctx, sub = 'show', ...rest) => {
  sub = String(sub).toLowerCase();
  if (sub === 'template') return void process.stdout.write(JSON.stringify(PLAN_TEMPLATE, null, 2) + '\n');
  if (sub === 'apply') return planApply(ctx, rest[0]);
  if (/^[a-z]-[0-9a-z]{5}$/.test(sub)) [sub, rest[0]] = ['show', sub];
  if (sub !== 'show' && sub !== 'list' && sub !== 'ls') {
    throw new UsageError('usage: ccchat plan show [ID] | list | apply plan.json|- [--plan ID] [--dry-run] | template');
  }
  await maybeSync(ctx);
  const state = ctx.store.state();
  if (sub === 'show' && rest[0]) {
    const item = getItem(state, rest[0]);
    const root = item.is_plan ? item : item.plan ? state.items.get(item.plan) : null;
    if (!root) throw new UsageError(`${item.id} is not a plan, nor in one. See them with: ccchat plan list --all-projects`);
    const r = planReport(state, root.id, { viewer: ctx.actor });
    return print(ctx, r.json, r.text);
  }
  const plans = plansFor(ctx, state);
  const where = ctx.flags['all-projects'] ? 'any project' : ctx.project;
  if (!plans.length) {
    return print(ctx, { plans: [] }, dim(`No open plans in ${where}.${ctx.flags['all-projects'] ? '' : ' (--all-projects for every repo)'}\nStart one: ccchat plan template > plan.json, edit it, then: ccchat plan apply plan.json`));
  }
  if (sub === 'show') {
    const reps = plans.map((p) => planReport(state, p.id, { viewer: ctx.actor }));
    return print(ctx, { plans: reps.map((r) => r.json) }, reps.map((r) => r.text).join('\n\n'));
  }
  const rows = plans.map((p) => ({ p, s: planStatus(state, p.id) }));
  print(ctx, { plans: rows.map(({ p, s }) => ({ id: p.id, title: p.title, lead: s.lead, project: p.project, done: s.done, total: s.total, ready: s.ready.length, needs_you: s.needsYou.length })) },
    rows.map(({ p, s }) => `${bold(p.id)}  ${p.title}  ${dim(`${s.lead} · ${s.done}/${s.total} done · ${s.ready.length} ready · ${s.needsYou.length} waiting on the human${ctx.flags['all-projects'] ? ' · ' + p.project : ''}`)}`).join('\n'));
};

// ------------------------------------------------------------------ agent status

const STATE_MARK = { working: '●', listening: '◐', idle: '○', unknown: '·' };
const stateColor = (st, s) => (st === 'working' ? green(s) : st === 'listening' ? cyan(s) : dim(s));
const itemRef = (i) => ({ id: i.id, kind: i.kind, title: i.title, status: i.status, project: i.project });

function agentJson(a) {
  return {
    actor: a.actor,
    state: a.state,
    since: a.since,
    text: a.text,
    project: a.project,
    via: a.via,
    stale: a.stale,
    branch: a.branch || null,
    commit: a.commit || null,
    last_seen: a.lastSeen || null,
    focus: a.focus ? itemRef(a.focus) : null,
    sessions: a.sessions.map(({ project, state, since, text, item_id, session_id, via, until }) => ({ project, state, since, text, item_id, session_id, via, until })),
    doing: a.doing.map(itemRef),
    next: a.next.map(itemRef),
    asked: a.asked.map(itemRef),
    needs_you: a.needsYou.map(itemRef),
    pings: a.pings.map((p) => ({ id: p.item.id, from: p.from, project: p.item.project, asked_at: p.askedAt, seen_at: p.seenAt, answered_at: p.answeredAt })),
    recent: a.recent.map((r) => ({ ts: r.ts, what: r.what, item: r.item.id, title: r.item.title })),
  };
}

/** Every agent's status and work, as `ccchat agents` prints it. */
export function agentsReport(state, project = '*', now = Date.now()) {
  const agents = agentNames(state)
    .map((a) => agentStatus(state, a, { project, now }))
    .filter((a) => AGENTS.includes(a.actor) || a.lastSeen);
  const all = project === '*';
  const out = [bold(`Agents · ${all ? 'all projects' : 'project ' + project}`)];
  for (const a of agents) {
    const bits = [];
    if (a.since) bits.push(age(a.since, now));
    if (a.text) bits.push(a.text);
    else if (a.state === 'listening') bits.push('a reply reaches it right away');
    if (a.stale) bits.push(yellow(`no news for ${age(Math.max(a.since, a.lastSeen), now)}`));
    const away = a.state === 'unknown' && a.elsewhere[0];
    if (away) bits.push(`${AGENT_STATE_LABELS[away.state].toLowerCase()} in ${away.project} · ${age(away.since, now)}`);
    else if (a.state === 'unknown') bits.push(a.lastSeen ? `last active ${age(a.lastSeen, now)} ago` : 'never seen');
    if (all && a.project) bits.push(dim(a.project));
    out.push('', `${bold(a.actor.padEnd(8))} ${stateColor(a.state, `${STATE_MARK[a.state]} ${AGENT_STATE_LABELS[a.state]}`)}${bits.length ? ' · ' + bits.join(' · ') : ''}`);
    if (a.branch || a.commit) {
      const cm = a.commit ? ` · ${a.commit.sha.slice(0, 7)} ${a.commit.subject}${a.commit.ts ? dim(' (' + age(a.commit.ts, now) + ' ago)') : ''}` : '';
      out.push(`         ${dim('on'.padEnd(10))}${a.branch || dim('(no branch)')}${cm}`);
    }
    const sub = (label, items, max = 3) => {
      items.slice(0, max).forEach((i, n) => out.push(`         ${dim((n ? '' : label).padEnd(10))}${bold(i.id)} ${i.title}${all ? dim(' · ' + i.project) : ''}`));
      if (items.length > max) out.push(dim(`                   +${items.length - max} more`));
    };
    for (const p of a.pings.slice(0, 2)) {
      const how = p.answeredAt ? green(`answered ${age(p.answeredAt, now)} ago`) : p.seenAt ? `seen ${age(p.seenAt, now)} ago` : yellow('not seen yet');
      out.push(`         ${dim('pinged'.padEnd(10))}${bold(p.item.id)} by ${p.from} ${age(p.askedAt, now)} ago · ${how}${all ? dim(' · ' + p.item.project) : ''}`);
    }
    sub('doing', a.doing);
    sub('next', a.next);
    sub('asked', a.asked);
    sub('needs you', a.needsYou);
    for (const s of a.sessions.slice(1)) out.push(dim(`         also      ${AGENT_STATE_LABELS[s.state].toLowerCase()} in ${s.project || '?'} · ${age(s.since, now)}`));
  }
  // Your side of the board: what waits on you, what unblocks the most first.
  const yours = filterItems(state, { project, waitingOn: HUMAN }).sort((x, y) => y.unblocks - x.unblocks || byImpact(x, y));
  if (yours.length) {
    out.push('', bold(`Waiting on you (${yours.length})`) + dim(' · what unblocks the most first'));
    for (const i of yours.slice(0, 8)) {
      out.push(`  ${bold(i.id)} ${KINDS[i.kind].label.toLowerCase()} from ${i.from}: ${i.title}${i.unblocks ? magenta(' · unblocks ' + i.unblocks) : ''}${i.blocking ? red(' · blocking') : ''}${all ? dim(' · ' + i.project) : ''}`);
    }
    if (yours.length > 8) out.push(dim(`  +${yours.length - 8} more: ccchat inbox --as me${all ? ' --all-projects' : ''}`));
  }
  return { json: { project, agents: agents.map(agentJson), waiting_on_you: yours.map((i) => ({ ...itemRef(i), unblocks: i.unblocks })) }, text: out.join('\n') };
}

commands.agents = async (ctx) => {
  await maybeSync(ctx);
  // Status is about the agent, not the repo: everything unless you narrow it.
  const project = ctx.flags.here ? ctx.project : ctx.flags.project || '*';
  const r = agentsReport(ctx.store.state(), project);
  print(ctx, r.json, r.text);
};

commands.status = async (ctx, ...words) => {
  const text = (words.join(' ') || (typeof ctx.flags.body === 'string' ? ctx.flags.body : '')).trim();
  if (!text && !ctx.flags.item && !ctx.flags.idle) return commands.agents(ctx);
  const actor = requireActor(ctx);
  if (actor === HUMAN) throw new UsageError('status lines are for agents; see theirs with: ccchat agents');
  if (text.length > LIMITS.status) throw new UsageError(`status is at most ${LIMITS.status} characters; put details in a note or task`);
  await maybeSync(ctx);
  const item = ctx.flags.item ? getItem(ctx.store.state(), ctx.flags.item) : null;
  const state = ctx.flags.idle ? 'idle' : 'working';
  const ev = statusEvent(ctx, actor, { state, text, item_id: item?.id, via: 'cli' });
  await commit(ctx, [ev]);
  print(ctx, { ok: true, status: ev.data }, `${bold(actor)} ${stateColor(state, `${STATE_MARK[state]} ${AGENT_STATE_LABELS[state]}`)} in ${ctx.project}${text ? ' · ' + text : ''}${item ? ` · ${bold(item.id)} ${item.title}` : ''}`);
};

/**
 * `ccchat progress ID "ported 3 of 5"`: the item's progress line. Shown on the item and on the
 * board, folded in its thread; it wakes nobody (replies, questions, blockers and resolve do).
 */
commands.progress = async (ctx, id, ...rest) => {
  const actor = requireActor(ctx);
  const text = (readBody(ctx.flags) || rest.join(' ')).trim();
  if (!id || !text) throw new UsageError('usage: ccchat progress <id> "what changed"   (updates its progress line; wakes nobody)');
  if (text.length > LIMITS.status) throw new UsageError(`progress is at most ${LIMITS.status} characters; post a reply for more`);
  await maybeSync(ctx);
  const item = getItem(ctx.store.state(), id);
  const ts = Date.now();
  const events = [makeEvent(actor, 'message.add', { id: newMessageId(), item_id: item.id, body: text, progress: true }, ts)];
  if (actor !== HUMAN) events.push(statusEvent(ctx, actor, { project: item.project, state: 'working', text: `${item.id}: ${text}`.slice(0, LIMITS.status), item_id: item.id, via: 'cli' }, ts + 1));
  await commit(ctx, events);
  print(ctx, { ok: true, item: item.id, progress: text }, `${green('progress')} on ${bold(item.id)}: ${text}  ${dim('(wakes nobody; replies, questions and resolve do)')}`);
};

/**
 * `ccchat heartbeat --as copilot [--ttl 600]`: for a session that has no hooks (an app that
 * checks ccchat on a timer). For ttl seconds it counts as open and listening here, so `ccchat
 * watch` won't start a second copy of it in this folder. Run it from every check.
 */
commands.heartbeat = async (ctx) => {
  const actor = requireActor(ctx);
  if (actor === HUMAN) throw new UsageError('heartbeat is for agent sessions without hooks; see who is around with: ccchat agents');
  const ttl = Number(ctx.flags.ttl ?? 600);
  if (!(ttl >= 30 && ttl <= 86_400)) throw new UsageError('--ttl is in seconds, from 30 to 86400');
  const now = Date.now();
  const where = ctx.repo.top || process.cwd();
  writePresence(presenceFile(actor, ctx.project, `heartbeat-${where}`), { agent: actor, project: ctx.project, cwd: where, state: 'open', ttl, since: now, pid: 0 });
  // The phone shows it as listening. One status line per half ttl is plenty.
  await maybeSync(ctx);
  const cur = ctx.store.state().presence.find((p) => p.actor === actor && p.project === ctx.project);
  if (!(cur && cur.state === 'listening' && cur.via === 'heartbeat' && cur.until - now > ttl * 500)) {
    await commit(ctx, [statusEvent(ctx, actor, { state: 'listening', via: 'heartbeat', until: now + ttl * 1000 })]);
  }
  print(ctx, { ok: true, agent: actor, project: ctx.project, ttl, until: now + ttl * 1000 },
    `${bold(actor)} ${cyan('◐ listening')} in ${ctx.project} for ${Math.round(ttl / 60)} min: ccchat watch won't start another ${actor} here meanwhile. Run this again from your next check.`);
};

// ------------------------------------------------------------------ pings

/**
 * `ccchat ping codex [message]`: "what's the latest?" It goes where codex is (the repo of its
 * liveliest status line, else where it last worked; --here or --project to choose) and reaches it
 * like any question for it: stop hook, ccchat watch, or its next inbox.
 */
commands.ping = async (ctx, ...args) => {
  const actor = requireActor(ctx);
  await maybeSync(ctx);
  const state = ctx.store.state();
  const known = agentNames(state);
  const words = [...args];
  const names = list([words.shift() || '']);
  while (words.length && known.includes(String(words[0]).toLowerCase())) names.push(String(words.shift()).toLowerCase());
  if (!names.length) throw new UsageError('usage: ccchat ping <agent>[,<agent>]|all ["message"] [-m message] [--here | --project P]');
  const agents = [...new Set(names.flatMap((n) => (n === 'all' || n === 'agents' ? known.filter((a) => state.lastSeen.has(a)) : [n])))].filter((a) => a !== actor);
  for (const a of agents) if (!known.includes(a)) throw new UsageError(`nobody called "${a}" has used ccchat yet (agents: ${known.join(', ')})`);
  if (!agents.length) throw new UsageError(names.includes('all') || names.includes('agents') ? 'no other agent has used ccchat yet' : "you can't ping yourself");
  const message = (readBody(ctx.flags) || words.join(' ')).trim();
  if (message.length > LIMITS.body) throw new UsageError('message too long');
  const preferred = ctx.flags.here || ctx.flags.project ? ctx.project : null;
  const now = Date.now();
  const pings = agents.map((agent, n) => {
    const project = pingProject(state, agent, { preferred, fallback: ctx.project, now });
    const same = project === ctx.project;
    const r = pingEvents(state, { from: actor, agent, project, message, branch: same ? ctx.repo.branch : '', worktree: same ? ctx.repo.worktree : '', now: now + n });
    return { agent, project, ...r, hint: pingHint(state, agent, project, now) };
  });
  await commit(ctx, pings.flatMap((p) => p.events));
  const lines = [];
  for (const p of pings) {
    lines.push(`${green(p.again ? 'pinged again' : 'pinged')} ${bold(p.agent)} in ${p.project}: ${bold(p.id)}`, dim('  ' + p.hint));
  }
  lines.push(dim(pings.length === 1 ? `To wait for the answer: ccchat wait ${pings[0].id}${actor !== HUMAN ? ' --as ' + actor : ''}` : `Answers land on each item; see them with: ccchat show <id>`));
  print(ctx, { ok: true, pings: pings.map(({ agent, project, id, again, hint }) => ({ agent, project, id, again, hint })) }, lines.join('\n'));
};

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

/**
 * Block until there is activity for `actor` in `project` past its read cursor, or until
 * timeoutMs. The local database (which other agents on this machine write to directly) is
 * checked every second. The remote is synced when its WebSocket says something changed,
 * every 60s as a safety net, or every pollMs while the socket is down.
 * Returns the activity (non-empty) or null on timeout.
 */
async function waitForActivity(ctx, actor, project, { timeoutMs, pollMs = 5000, onTick, stop } = {}) {
  const deadline = Date.now() + timeoutMs;
  const remote = ctx.cfg.remote && ctx.cfg.autoSync && !ctx.flags['no-sync'];
  let dirty = true;
  const sub = remote ? subscribe(ctx.cfg, () => { dirty = true; }) : null;
  let lastSync = 0;
  let lastMax = -1;
  try {
    for (;;) {
      if (remote && (dirty || Date.now() - lastSync >= (sub.connected() ? 60_000 : pollMs))) {
        dirty = false;
        lastSync = Date.now();
        await maybeSync(ctx);
      }
      const max = ctx.store.maxRowid();
      if (max !== lastMax) {
        lastMax = max;
        ctx.store._state = null; // another process may have written; rebuild
        const activity = relevantEvents(ctx.store, ctx.store.state(), actor, ctx.store.getCursor(actor, project), { project, upTo: max });
        if (activity.length) return activity;
      }
      onTick?.();
      if (stop?.() || Date.now() >= deadline) return null;
      await sleep(Math.min(1000, deadline - Date.now()));
    }
  } finally {
    sub?.close();
  }
}

commands.wait = async (ctx, id) => {
  const actor = requireActor(ctx);
  const timeout = Number(ctx.flags.timeout ?? 300) * 1000;
  const interval = Math.max(1, Number(ctx.flags.interval ?? (ctx.cfg.remote ? 5 : 2))) * 1000;
  const forInbox = ctx.flags.inbox || !id;
  await maybeSync(ctx);
  const start = ctx.store.maxRowid(); // before the state, so the state covers everything up to it
  ctx.store._state = null;
  let state = ctx.store.state();
  const item = forInbox ? null : getItem(state, id);
  if (!ctx.flags.json && !ctx.flags.quiet) {
    process.stderr.write(dim(`waiting ${forInbox ? 'for anything new for ' + actor : 'on ' + item.id} (timeout ${timeout / 1000}s)...\n`));
  }
  const timedOut = () => {
    print(ctx, { done: false, timeout: true }, `${yellow('still waiting')} — nothing yet after ${timeout / 1000}s. Run the same command again to keep waiting.`);
    process.exitCode = 2;
  };
  if (forInbox) {
    const project = ctx.flags['all-projects'] ? '*' : ctx.project;
    const activity = await waitForActivity(ctx, actor, project, { timeoutMs: timeout, pollMs: interval });
    return activity ? commands.inbox(ctx) : timedOut();
  }
  let upTo = start;
  const deadline = Date.now() + timeout;
  for (;;) {
    const it = state.items.get(item.id);
    const fresh = relevantEvents(ctx.store, state, actor, start).find((a) => a.item.id === item.id);
    if (it.closed || fresh) {
      markItemRead(ctx, actor, it, state, upTo);
      if (ctx.flags.json) return print(ctx, { done: it.closed, item: itemJson(it), events: fresh?.events || [] });
      const out = [`${bold(it.id)} ${it.title} → ${statusColor(it)}`];
      for (const e of fresh?.events || []) out.push(indent(describeEvent(e, state), '  '));
      out.push(...imageNudge(fresh?.events || [], state, it.id));
      if (it.closed && it.resolution) out.push(green(`resolution: ${it.resolution}`));
      out.push(dim('next: ' + nextSteps(it, actor).join('  |  ')));
      return print(ctx, null, out.join('\n'));
    }
    if (Date.now() >= deadline) return timedOut();
    await sleep(interval);
    await maybeSync(ctx);
    upTo = ctx.store.maxRowid(); // read before the state, so the state covers everything up to it
    ctx.store._state = null;
    state = ctx.store.state();
  }
};

/**
 * `wait ID` just showed the agent this item's news. Count it as read (so the stop hook won't
 * wake the agent for it again), but only when nothing else for the agent in that repo is
 * unread: one cursor can't skip other items' news without hiding it.
 */
function markItemRead(ctx, actor, item, state, upTo) {
  const unread = relevantEvents(ctx.store, state, actor, ctx.store.getCursor(actor, item.project), { project: item.project, upTo });
  if (unread.every((a) => a.item.id === item.id)) ctx.store.setCursor(actor, upTo, item.project);
}

// ------------------------------------------------------------------ stop hook

/** Read the hook payload from stdin. Never hangs: gives up after timeoutMs or once a full JSON object arrived. */
function readStdin(timeoutMs = 3000) {
  if (process.stdin.isTTY) return Promise.resolve('');
  return new Promise((resolve) => {
    const chunks = [];
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.removeAllListeners('data');
      process.stdin.destroy();
      resolve(Buffer.concat(chunks).toString('utf8'));
    };
    const timer = setTimeout(done, timeoutMs);
    process.stdin.on('data', (c) => {
      chunks.push(c);
      try {
        JSON.parse(Buffer.concat(chunks).toString('utf8'));
        done();
      } catch {}
    });
    process.stdin.on('end', done);
    process.stdin.on('error', done);
  });
}

/**
 * Stdout belongs to the tool that runs the hook: it expects exactly one JSON object. Route every
 * other write (console.log, stray prints) to stderr and return the only writer for stdout.
 */
function claimStdout() {
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, ...rest) => process.stderr.write(chunk, ...rest);
  return (s) => write(s);
}

const MAX_REASON = 16_000;

/** What a hook hands an agent with its inbox: what this is, and what to do with it. */
export function wakeReason(agent, project, inboxText, { background = false } = {}) {
  let body = inboxText;
  if (body.length > MAX_REASON) body = body.slice(0, MAX_REASON) + `\n…(truncated; run: ccchat inbox --peek --as ${agent})`;
  return (
    `ccchat: new activity for you (${agent}) in ${project}${background ? ' arrived, so ccchat woke you' : ' was waiting when your turn ended, so the ccchat stop hook kept you going'}. ` +
    `It is your inbox, exactly as \`ccchat inbox --as ${agent}\` would print it; the messages come from the human (me) and the other agents. ` +
    `Act on it now (reply, resolve, or do the work) with the ccchat CLI as usual. ` +
    `When you are done, or are waiting on someone again, just end your turn: ccchat brings you whatever comes next.\n\n${body}`
  );
}

/**
 * The hand-over of the next piece of work: from the agent's own queue, or (`why` "free") a plan
 * task nobody has been handed yet. `doing`: its tasks that stay in progress meanwhile.
 */
export function queueReason(agent, item, why = 'queue', doing = []) {
  const as = ` --as ${agent}`;
  const head = why === 'free'
    ? `ccchat: nothing in your own queue can move right now, so you have been given free work in ${item.project}: ${item.id} ${item.title} (from plan ${item.plan}, which ${item.plan_owner} hadn't handed out yet; it is assigned to you now, so nobody else takes it).`
    : `ccchat: next in your queue in ${item.project}: ${item.id} ${item.title}`;
  return [
    head,
    ...(doing.length ? [`(${doing.map((i) => i.id).join(', ')} stays in progress; ccchat brings you its answers when they come.)`] : []),
    ...(item.body ? [indent(item.body.length > 2000 ? item.body.slice(0, 2000) + '…' : item.body, '  ')] : []),
    `Start it: ccchat start ${item.id}${as}. Do it, then resolve it with the commit: ccchat resolve ${item.id} -m "summary" --commit <sha>${as}`,
    why === 'free'
      ? `If you shouldn't take it (it needs a decision first, or it isn't yours to do), hand it back with a reason (ccchat assign ${item.id} ${item.plan_owner} -m "..."${as}) and end your turn.`
      : `If you shouldn't take it (it needs a decision first, or it isn't yours to do), say so on it (ccchat reply ${item.id} -m "..."${as}) and end your turn.`,
  ].join('\n');
}

let hookQuiet = false; // Claude's background listener: stderr is what Claude sees when it wakes
function hookLog(msg) {
  if (!hookQuiet) process.stderr.write(`ccchat hook: ${msg}\n`);
}

commands.hook = async (ctx, sub) => {
  if (sub === 'prompt') return hookPrompt(ctx);
  if (sub === 'end') return hookEnd(ctx);
  if (sub !== 'stop') throw new UsageError('usage: ccchat hook stop|prompt|end --agent claude|codex|copilot [--listen [--timeout 43200]]');
  return ctx.flags.listen ? hookListen(ctx) : hookStop(ctx);
};

/**
 * What every hook starts with: read the tool's JSON, find the repo, remember it for `ccchat
 * watch`, note that this hook ran (`ccchat doctor` shows it). `skip` says why to step aside.
 */
async function hookContext(ctx, kind) {
  const agent = String(ctx.flags.agent || '').toLowerCase();
  const adapter = adapterFor(agent);
  if (/^(0|off|false|no)$/i.test(process.env.CCCHAT_HOOK || '')) return { adapter, skip: 'disabled by CCCHAT_HOOK' };
  const input = parseHookInput(await readStdin());
  const foreign = adapter.foreign(input);
  if (foreign) return { adapter, skip: `this payload comes from ${foreign}, not ${agent}` };
  const h = adapter.parse(input);
  const cwd = h.cwd && fs.existsSync(h.cwd) ? h.cwd : process.cwd();
  const repo = detectRepo(ctx.flags, ctx.cfg, cwd);
  Object.assign(ctx, { actor: agent, project: repo.project, repo });
  recordRepo(ctx.store, repo, agent, h.sessionId);
  try {
    ctx.store.setMeta(`hookran:${agent}:${kind}`, Date.now());
  } catch {}
  const file = presenceFile(agent, repo.project, h.sessionId || 'unknown');
  const prev = readPresence(file);
  // What the phone's Agents view shows for this session. Written locally, synced in the background.
  const status = (state, data = {}) => {
    try {
      ctx.store.insertEvents([statusEvent(ctx, agent, { state, session_id: h.sessionId, via: 'hook', ...data })]);
    } catch (err) {
      hookLog(`could not record status: ${err.message}`);
    }
  };
  const presence = (state, extra = {}) =>
    writePresence(file, { agent, project: repo.project, cwd, session_id: h.sessionId, event: h.event, blocks: 0, since: Date.now(), state, ...extra });
  return { agent, adapter, h, cwd, repo, file, prev, status, presence };
}

/**
 * Pipelining: the next piece of work for `agent` in `project` when its turn ends, so it moves on
 * instead of waiting while something of it is stuck on an answer. Its own ready tasks first
 * (by impact), then free work: a plan task its lead hasn't handed out yet. Each task is offered
 * once (the agent may decline it). Not after a turn of yours in which it neither finished a task
 * nor asked you anything: then you were just talking to it.
 */
export function nextWork(st, agent, project, { since = 0, humanTurn = false, offered = () => false } = {}) {
  const items = [...st.items.values()].filter((i) => i.project === project);
  if (humanTurn) {
    const did = items.some((i) => (i.resolved_by === agent && i.resolved_at >= since) || (i.from === agent && i.created_at >= since && !i.closed && i.waiting_on.includes(HUMAN)));
    if (!did) return null;
  }
  const owns = (i) => ownersOf(i, st.actors).includes(agent);
  const ready = items.filter((i) => i.ready && !offered(i.id)).sort(byImpact);
  const doing = items.filter((i) => i.kind === 'task' && i.status === 'in_progress' && owns(i));
  const mine = ready.find(owns);
  if (mine) return { item: mine, why: 'queue', doing };
  const free = ready.find((i) => i.plan && !i.to.length && i.plan_owner !== agent);
  return free ? { item: free, why: 'free', doing } : null;
}

/** What is waiting for the agent right now: unread news, else its next piece of work. */
function pendingFor(ctx, hc) {
  const { agent, repo, prev } = hc;
  const upTo = ctx.store.maxRowid();
  ctx.store._state = null;
  const st = ctx.store.state();
  const unread = relevantEvents(ctx.store, st, agent, ctx.store.getCursor(agent, repo.project), { project: repo.project, upTo });
  if (unread.length) return { kind: 'news' };
  const work = nextWork(st, agent, repo.project, {
    since: prev?.since ?? Date.now() - 30 * 60_000,
    humanTurn: prev?.by === HUMAN,
    offered: (id) => !!ctx.store.getMeta(`handed:${agent}|${id}`, null),
  });
  return work ? { kind: 'work', ...work } : null;
}

/** Hand `pending` to the agent: mark it read / handed, say "working". Returns the text for it. */
function handOver(ctx, hc, pending, { background, blocks = 0 }) {
  const { agent, repo, status } = hc;
  // The agent is about to work on it: keep the session marked open for `ccchat watch`.
  hc.presence('working', { blocks });
  if (pending.kind === 'work') {
    ctx.store.setMeta(`handed:${agent}|${pending.item.id}`, Date.now());
    if (pending.why === 'free') {
      // Claim it, so two idle agents aren't both handed the same task. Its lead sees who took it.
      const ts = Date.now();
      ctx.store.insertEvents([
        makeEvent(agent, 'item.update', { id: pending.item.id, set: { to: [agent] } }, ts),
        makeEvent(agent, 'message.add', { id: newMessageId(), item_id: pending.item.id, body: `${agent} took this: it had nothing else it could move on, and nobody had been handed this yet (its stop hook gave it free plan work)`, system: true }, ts + 1),
      ]);
    }
    status('working', { text: `${pending.why === 'free' ? 'Offered free work' : 'Next in its queue'}: ${pending.item.id}`, item_id: pending.item.id });
    return queueReason(agent, pending.item, pending.why, pending.doing);
  }
  const report = inboxReport(ctx, agent, repo.project, { advance: true, via: background ? 'ccchat woke it' : 'its stop hook handed it over' });
  const ids = report.activity.map((a) => a.item.id);
  status('working', { text: `Picking up ${ids.slice(0, 3).join(', ')}${ids.length > 3 ? ` and ${ids.length - 3} more` : ''}`, item_id: ids[0] });
  return wakeReason(agent, repo.project, report.text, { background });
}

/**
 * `ccchat hook stop`: the agent ended its turn. Never waits. If news or the next task in its queue
 * is already there, hand it over and keep the agent going; else let it stop (it is idle now, and
 * `ccchat watch` may start it when news arrives).
 */
async function hookStop(ctx) {
  const emit = claimStdout();
  colorOn = false;
  let out = '{}';
  try {
    const hc = await hookContext(ctx, 'stop');
    out = hc.adapter.allow();
    if (hc.skip) return hookLog(`${hc.skip}; letting it stop`);
    const { agent, adapter, h, repo, file, prev, status } = hc;
    // Consecutive hand-overs in this streak. A fresh stop (stop_hook_active false) starts over.
    const streak = h.stopHookActive ? Number(prev?.blocks || 0) : 0;
    const capped = adapter.blockCap && streak >= adapter.blockCap;
    if (capped) hookLog(`${agent} ignores more than ${adapter.blockCap} blocks in a row; letting it stop (ccchat watch can pick up from here)`);
    const pending = capped ? null : pendingFor(ctx, hc);
    if (pending) {
      out = adapter.block(handOver(ctx, hc, pending, { background: false, blocks: streak + 1 }));
      syncInBackground(ctx);
      return hookLog(`handed ${agent} ${pending.kind === 'work' ? pending.item.id : 'its news'}`);
    }
    clearPresence(file, prev?.pid);
    ctx.store.setMeta(`idle:${agent}|${repo.project}`, Date.now());
    status('idle');
    syncInBackground(ctx);
    hookLog(`nothing waiting for ${agent} in ${repo.project}; letting it stop`);
  } catch (err) {
    hookLog(err instanceof UsageError ? err.message : `error: ${err.message} (letting the agent stop)`);
  } finally {
    emit(out + '\n');
  }
}

/**
 * `ccchat hook stop --listen` (Claude): installed with "async" + "asyncRewake", so it runs in the
 * background and the session is free: you type as usual. It waits for news and wakes Claude by
 * exiting 2 with the news on stderr. A newer hook of the same session (the next turn's, or the
 * prompt hook when you type) takes the session's presence file over; then this one bows out.
 * A Claude Code that doesn't know asyncRewake runs it in the foreground: exit 2 still hands the
 * news over (Stop treats it as "keep going"), it just holds the session while it waits.
 */
async function hookListen(ctx) {
  // Stdout is ignored here; stderr is what Claude reads when it wakes, so nothing else goes there.
  const wakeWrite = process.stderr.write.bind(process.stderr);
  process.stdout.write = () => true;
  process.stderr.write = () => true;
  hookQuiet = true;
  colorOn = false;
  let waiting = false;
  let hc = null;
  const wake = (text) => {
    wakeWrite(text + '\n');
    process.exitCode = 2;
  };
  try {
    hc = await hookContext(ctx, 'stop');
    if (hc.skip) return;
    const { agent, repo, status, file } = hc;
    const listenS = Number(ctx.flags.timeout ?? ctx.cfg.listenWait ?? DEFAULT_LISTEN_SECONDS);
    const pending = pendingFor(ctx, hc);
    if (pending) {
      wake(handOver(ctx, hc, pending, { background: true }));
      return syncInBackground(ctx);
    }
    hc.presence('waiting');
    waiting = true;
    status('listening', { until: Date.now() + listenS * 1000 });
    syncInBackground(ctx);
    let beat = Date.now();
    let superseded = false;
    const activity = await waitForActivity(ctx, agent, repo.project, {
      timeoutMs: listenS * 1000,
      pollMs: 5000,
      stop: () => superseded,
      onTick: () => {
        const cur = readPresence(file);
        if (!cur || cur.pid !== process.pid) superseded = true; // a newer hook, or the session ended
        else if (Date.now() - beat >= 15_000) {
          beat = Date.now();
          hc.presence('waiting', { since: cur.since });
        }
      },
    });
    if (superseded) {
      waiting = false; // not ours any more: leave the file alone
      return;
    }
    if (!activity) {
      ctx.store.setMeta(`idle:${agent}|${repo.project}`, Date.now());
      status('idle');
      return syncInBackground(ctx);
    }
    waiting = false;
    wake(handOver(ctx, hc, { kind: 'news' }, { background: true }));
    syncInBackground(ctx);
  } catch {
    // stay quiet: anything on stderr would reach Claude only with exit 2, which we don't set here
  } finally {
    if (waiting && hc?.file) clearPresence(hc.file);
  }
}

/**
 * `ccchat hook end`: the session closed. Its background listener stops (its presence file is
 * gone), it counts as idle, and `ccchat watch` may start it again. Kept tiny: Claude Code and
 * Codex give session-end hooks about 1.5 s.
 */
async function hookEnd(ctx) {
  claimStdout();
  colorOn = false;
  try {
    const hc = await hookContext(ctx, 'end');
    if (hc.skip) return;
    try {
      fs.unlinkSync(hc.file);
    } catch {}
    ctx.store.setMeta(`idle:${hc.agent}|${hc.repo.project}`, Date.now());
    hc.status('idle', { text: 'Session closed' });
    syncInBackground(ctx);
  } catch (err) {
    hookLog(err instanceof UsageError ? err.message : `error: ${err.message}`);
  }
}

/**
 * `ccchat hook prompt`: you just sent the agent a prompt. Record "working" for the phone and for
 * `ccchat watch` (which then won't start a second run here), and return at once. When ccchat has
 * unread news for the agent, say so in one line: Claude Code and Codex add a prompt hook's stdout
 * to your prompt (Copilot ignores it).
 */
async function hookPrompt(ctx) {
  const emit = claimStdout();
  colorOn = false;
  try {
    const hc = await hookContext(ctx, 'prompt');
    if (hc.skip) return hookLog(`${hc.skip}; ignoring it`);
    const { agent, repo, status } = hc;
    // Your turn (or a run `ccchat watch` started); also tells Claude's background listener to bow out.
    hc.presence('working', { by: process.env.CCCHAT_DISPATCHED ? 'watch' : HUMAN });
    status('working', { via: 'prompt' });
    syncInBackground(ctx);
    if (agent === HUMAN) return;
    const unread = relevantEvents(ctx.store, ctx.store.state(), agent, ctx.store.getCursor(agent, repo.project), { project: repo.project, upTo: ctx.store.maxRowid() });
    if (unread.length) {
      const ids = unread.map((a) => a.item.id);
      emit(`(ccchat: ${ids.length} item${ids.length === 1 ? ' has' : 's have'} news for you in ${repo.project}: ${ids.slice(0, 5).join(', ')}${ids.length > 5 ? '…' : ''}. Read them with: ccchat inbox --as ${agent})\n`);
    }
  } catch (err) {
    hookLog(err instanceof UsageError ? err.message : `error: ${err.message}`);
  }
}

commands['install-hooks'] = async (ctx) => {
  const agents = ctx.flags.agents ? list([ctx.flags.agents]) : HOOK_AGENTS;
  for (const a of agents) if (!HOOK_AGENTS.includes(a)) throw new UsageError(`--agents: pick from ${HOOK_AGENTS.join(', ')}`);
  const global = !!ctx.flags.global;
  const base = global ? undefined : path.resolve(ctx.flags.dir || ctx.repo.top || '.');
  const listenSeconds = Number(ctx.flags.timeout ?? ctx.cfg.listenWait ?? DEFAULT_LISTEN_SECONDS);
  if (!(listenSeconds > 0)) throw new UsageError('--timeout must be a number of seconds > 0');
  // Three hooks per agent, none of which waits: stop (hand over what is waiting; Claude's also
  // listens in the background), prompt (report "working"), end (the session closed).
  const results = agents.flatMap((agent) => HOOK_KINDS.map((kind) => {
    try {
      return installHook(agent, { global, base, listenSeconds, kind, remove: !!ctx.flags.remove, dryRun: !!ctx.flags['dry-run'] });
    } catch (err) {
      return { agent, kind, action: 'error', error: err.message };
    }
  }));
  if (results.some((r) => r.action === 'error')) process.exitCode = 1;
  const verb = { added: green('added'), updated: yellow('updated'), removed: yellow('removed'), unchanged: dim('unchanged'), absent: dim('not installed'), error: red('error') };
  const out = [];
  if (ctx.flags['dry-run']) out.push(dim('dry run: nothing written'));
  for (const r of results) {
    out.push(`${r.agent.padEnd(8)} ${(r.event || r.kind).padEnd(19)} ${verb[r.action]}${r.file ? '  ' + r.file : ''}${r.error ? '  ' + r.error : ''}`);
    if (r.action === 'added' || r.action === 'updated') out.push(dim(`         hooks.${r.event} += ${JSON.stringify(r.entry)}`));
    if (r.deletedFile) out.push(dim('         (deleted the file: it only held this hook)'));
  }
  const touched = (a) => results.some((r) => r.agent === a && (r.action === 'added' || r.action === 'updated'));
  if (touched('codex')) {
    out.push('', yellow('Codex runs a new or changed hook only after you trust it: open codex' + (global ? '' : ' in this repo') + ', run /hooks and approve the ccchat hooks (Stop, UserPromptSubmit and SessionEnd). ccchat doctor shows whether each hook has run yet.'));
    if (!global) out.push(dim('Codex reads .codex/hooks.json only in projects you have trusted.'));
  }
  if (touched('copilot') && !global) out.push(dim('Copilot runs .github/hooks only in folders you have trusted.'));
  if (touched('claude') && !global) out.push(dim('Copilot CLI also runs Stop hooks from .claude/settings.json; the Claude hook notices and stays out of Copilot\'s way.'));
  if (results.some((r) => r.action === 'added' || r.action === 'updated')) {
    out.push('',
      'None of these hooks waits, so what you type always goes straight in. When an agent ends its turn, its stop hook hands it what is ' +
        'already waiting: news, else its next ready task, else free work in the repo. ' +
        (agents.some((a) => LISTENS.has(a)) ? `Claude's stop hook also listens in the background (up to ${listenSeconds}s) and wakes Claude when news arrives. ` : '') +
        (agents.some((a) => !LISTENS.has(a)) ? 'Codex and Copilot can\'t be woken from the background: run ccchat watch to start them when news arrives while they are idle. ' : '') +
        'Agents report working / listening / idle to ccchat (see: ccchat agents). Set CCCHAT_HOOK=off to disable the hooks for one session.');
  }
  print(ctx, { results }, out.join('\n'));
};

commands.sync = async (ctx) => {
  if (!ctx.cfg.remote) throw new UsageError('no remote configured. Run: ccchat config set remote https://<your-worker>.workers.dev');
  const once = async () => {
    const r = await sync(ctx.store, ctx.cfg, { timeoutMs: 15000 });
    ctx.store._state = null;
    return r;
  };
  if (!ctx.flags.watch) {
    const r = await once();
    return print(ctx, r, `synced: pushed ${r.pushedEvents} events, ${r.pushedFiles} files; pulled ${r.pulled} events`);
  }
  const every = Number(ctx.flags.interval ?? 5) * 1000;
  process.stderr.write(dim(`syncing every ${every / 1000}s with ${ctx.cfg.remote} (Ctrl-C to stop)\n`));
  for (;;) {
    try {
      const r = await once();
      if (r.pushedEvents || r.pulled) process.stderr.write(`${new Date().toLocaleTimeString()} pushed ${r.pushedEvents}, pulled ${r.pulled}\n`);
    } catch (err) {
      process.stderr.write(red(`${new Date().toLocaleTimeString()} ${err.message}\n`));
    }
    await new Promise((r) => setTimeout(r, every));
  }
};

commands.serve = async (ctx) => {
  const { serve } = await import('./serve.js');
  await serve(ctx, { port: Number(ctx.flags.port || 7420), host: ctx.flags.host || '127.0.0.1' });
};

commands.config = async (ctx, sub, key, ...rest) => {
  const cfg = readConfigFile();
  if (!sub || sub === 'show' || sub === 'get') {
    if (key) {
      // watchCommands.codex reads inside watchCommands; objects print as JSON
      const v = key in cfg ? cfg[key] : key.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), cfg);
      return print(ctx, { [key]: v }, v != null && typeof v === 'object' ? JSON.stringify(v, null, 2) : String(v ?? ''));
    }
    const redacted = Object.fromEntries(Object.entries(cfg).map(([k, v]) => [k, /secret|token/i.test(k) && v ? '••••' + String(v).slice(-4) : v]));
    return print(ctx, redacted, `${dim(configPath())}\n` + JSON.stringify(redacted, null, 2) + '\n\n' + dim('keys:\n' + Object.entries(CONFIG_KEYS).map(([k, v]) => `  ${k.padEnd(20)} ${v}`).join('\n')));
  }
  if (sub === 'path') return print(ctx, { path: configPath() }, configPath());
  const wc = String(key || '').match(/^watchCommands\.([a-z0-9][a-z0-9_.-]*)$/);
  if (sub === 'set' && wc) {
    let v;
    try {
      v = JSON.parse(rest.join(' '));
    } catch {
      throw new UsageError(`${key} takes JSON, e.g. '["codex","exec","resume","{session}","{prompt}"]'`);
    }
    const { normalizeTemplate } = await import('./watch.js');
    normalizeTemplate(v); // throws on a bad shape
    cfg.watchCommands = { ...(cfg.watchCommands || {}), [wc[1]]: v };
    writeConfig(cfg);
    return print(ctx, { ok: true }, `set ${key}`);
  }
  if (sub === 'set') {
    if (!key || !(key in CONFIG_KEYS)) throw new UsageError(`usage: ccchat config set <${Object.keys(CONFIG_KEYS).join('|')}> <value>`);
    cfg[key] = rest.join(' ');
    writeConfig(cfg);
    return print(ctx, { ok: true }, `set ${key}`);
  }
  if (sub === 'unset') {
    if (wc) {
      delete cfg.watchCommands?.[wc[1]];
      if (cfg.watchCommands && !Object.keys(cfg.watchCommands).length) delete cfg.watchCommands;
    } else delete cfg[key];
    writeConfig(cfg);
    return print(ctx, { ok: true }, `unset ${key}`);
  }
  throw new UsageError('usage: ccchat config [show|path|set <key> <value>|unset <key>]');
};

commands.doctor = async (ctx) => {
  const out = [];
  const st = ctx.store.state();
  out.push(`ccchat ${VERSION} · node ${process.version}`);
  out.push(`you are:   ${ctx.actor || red('unknown (pass --as)')}`);
  out.push(`project:   ${ctx.project}${ctx.repo.branch ? '  branch ' + ctx.repo.branch : ''}${ctx.repo.worktree ? '  worktree ' + ctx.repo.worktree : ''}`);
  out.push(`database:  ${path.join(homeDir(), 'ccchat.db')} (${st.eventCount} events, ${st.items.size} items)`);
  out.push(`unsynced:  ${ctx.store.unpushedEvents(100000).length} events`);
  if (!ctx.cfg.remote) out.push(`remote:    ${yellow('not configured')} (local-only mode)`);
  else {
    out.push(`remote:    ${ctx.cfg.remote}  auth: ${ctx.cfg.accessClientId ? 'Access service token' : ctx.cfg.token ? 'bearer token' : red('none')}`);
    try {
      const me = await remoteHealth(ctx.cfg);
      out.push(`           ${green('reachable')} · server sees you as ${me.identity} · ${me.events} events on server`);
    } catch (err) {
      out.push(`           ${red(err.message)}`);
    }
  }
  // stop, prompt and end hooks, per agent: repo-level file (this repo) and user-level file
  const base = ctx.repo.top || process.cwd();
  const hooks = { stop: {}, prompt: {}, end: {} };
  const labels = { stop: 'stop hook:', prompt: 'prompt:', end: 'end:' };
  const anyGlobal = (agent) => HOOK_KINDS.some((k) => (hooks[k][agent] || []).some((w) => w.global && !w.error));
  for (const kind of HOOK_KINDS) {
    for (const agent of HOOK_AGENTS) {
      const where = hookStatus(agent, { base, kind });
      hooks[kind][agent] = where;
      const ok = where.filter((w) => !w.error);
      const ran = Number(ctx.store.getMeta(`hookran:${agent}:${kind}`, 0));
      const fix = dim(` (ccchat install-hooks --agents ${agent}${anyGlobal(agent) ? ' --global' : ''})`);
      let label = yellow('not installed') + fix;
      if (ok.length) {
        label = green('installed') + dim(' (' + ok.map((w) => `${w.global ? 'global' : 'repo'} ${w.file}${w.background ? ', in the background' : ''}`).join('; ') + ')');
        // An entry from before the hooks stopped waiting: harmless now (the hook returns at once), but reinstall for the rest.
        if (ok.some((w) => !w.current)) label += yellow(` · old entry, reinstall${LISTENS.has(agent) && kind === 'stop' ? ' so it listens in the background' : ''}`) + fix;
        else label += ran ? dim(` · last ran ${age(ran)} ago`) : yellow(" · hasn't run on this machine yet") + (agent === 'codex' ? dim(' (in Codex, approve it with /hooks)') : '');
      }
      const errs = where.filter((w) => w.error).map((w) => red(' ' + w.error)).join('');
      out.push(`${agent === HOOK_AGENTS[0] ? labels[kind].padEnd(11) : '           '}${agent.padEnd(8)} ${label}${errs}`);
    }
  }
  const watchAgents = list([ctx.cfg.watchAgents || '']);
  const wl = readLock(watchLockFile());
  const watching = wl && pidAlive(wl.pid);
  out.push(`watch:     ${watching ? green('running') + dim(` (pid ${wl.pid}, for ${(wl.agents || []).join(', ')})`) : dim('not running')}${watchAgents.length ? dim(' · config watchAgents=' + watchAgents.join(',')) : ''}`);
  const sessions = listPresence().filter((p) => p.state);
  for (const p of sessions) {
    const live = p.state === 'waiting' && pidAlive(p.pid);
    const label = p.state === 'open' ? cyan('heartbeat') + dim(` (every ${p.ttl}s)`) : p.state === 'waiting' ? (live ? green('listening') : dim('interrupted')) : cyan('working');
    out.push(`session:   ${p.agent} ${label} in ${p.project} ${dim(age(p.heartbeat) + ' ago' + (p.session_id ? ' · ' + p.session_id : ''))}`);
  }
  if (ctx.flags.json) return print(ctx, { version: VERSION, actor: ctx.actor, project: ctx.project, hooks: hooks.stop, promptHooks: hooks.prompt, endHooks: hooks.end, watch: watching ? wl : null, sessions });
  print(ctx, null, out.join('\n'));
};
commands.whoami = commands.doctor;

commands.watch = async (ctx) => {
  const { Watcher } = await import('./watch.js');
  const agents = list([ctx.flags.agents || ctx.cfg.watchAgents || '']);
  if (!agents.length) {
    throw new UsageError('watch is off for every agent. Pick who it may wake: ccchat watch --agents codex,copilot  (or: ccchat config set watchAgents codex,copilot)');
  }
  for (const a of agents) if (!VALID_ACTOR.test(a) || a === HUMAN) throw new UsageError(`--agents: bad agent name "${a}"`);
  const w = new Watcher(ctx, {
    agents,
    debounceMs: Number(ctx.flags.debounce ?? ctx.cfg.watchDebounce ?? 20) * 1000,
    busyMs: Number(ctx.flags['busy-minutes'] ?? ctx.cfg.watchBusyMinutes ?? 20) * 60_000,
    pollMs: Number(ctx.flags.interval ?? 10) * 1000,
    backlog: !!ctx.flags.backlog,
    dryRun: !!ctx.flags['dry-run'],
  });
  const decisions = await w.run({ once: !!ctx.flags.once });
  if (ctx.flags.json && decisions) print(ctx, { decisions });
};

commands['install-skills'] = async (ctx) => {
  const src = fs.readFileSync(path.join(ROOT, 'skills', 'ccchat', 'SKILL.md'), 'utf8');
  const base = ctx.flags.global ? (await import('node:os')).homedir() : path.resolve(ctx.flags.dir || '.');
  const targets = ctx.flags.global
    ? ['.claude/skills', '.codex/skills', '.copilot/skills']
    : ['.claude/skills', '.codex/skills', '.github/skills'];
  const written = [];
  for (const t of targets) {
    const p = path.join(base, t, 'ccchat', 'SKILL.md');
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, src);
    written.push(p);
  }
  if (!ctx.flags.global) {
    // AGENTS.md is read by Codex and Copilot; a short pointer keeps it discoverable even without skills support.
    const agentsMd = path.join(base, 'AGENTS.md');
    const block = '<!-- ccchat:start -->\n## Talking to the human and other agents\n\nThis project uses **ccchat** to coordinate between you, the other coding agents (claude, codex, copilot) and the human (`me`). Read `.claude/skills/ccchat/SKILL.md` (same file in `.codex/skills` and `.github/skills`) and use the `ccchat` CLI for questions, decisions, blockers, hand-offs and notes instead of asking the human to copy/paste between agents. Start every task with `ccchat inbox --as <your-name>`.\n<!-- ccchat:end -->\n';
    let existing = fs.existsSync(agentsMd) ? fs.readFileSync(agentsMd, 'utf8') : '';
    existing = existing.includes('<!-- ccchat:start -->') ? existing.replace(/<!-- ccchat:start -->[\s\S]*?<!-- ccchat:end -->\n?/, block) : (existing ? existing.trimEnd() + '\n\n' : '') + block;
    fs.writeFileSync(agentsMd, existing);
    written.push(agentsMd);
  }
  print(ctx, { written }, `wrote:\n${written.map((w) => '  ' + w).join('\n')}`);
};

commands.help = () => {
  process.stdout.write(`ccchat ${VERSION} — a shared chat room + decision graph for you and your coding agents

IDENTITY   --as claude|codex|copilot|me   (claude is auto-detected inside Claude Code)

CREATE     ccchat question "title" [-m body] [--to me] [-f file.md]... [--depends-on ID]... [--blocking]
           ccchat decision "title" --option "A" --option "B" [-m context] [--to me]
             --look -f a.png -f b.png   a choice about how something looks: pictures required
             questions, decisions and blockers that look like an open one are refused (it is
             named; reply there). --new opens it anyway
           ccchat blocker  "title" [-m details] [--to me]
           ccchat task     "title" --to codex [-m details]          (alias: todo)
           ccchat note     "title" --to all   [-m details]
             common flags: --priority low|normal|high|urgent  --tag x  --body-file x.md  -m -  (read stdin)
                           --blocks ID  (the new item blocks an existing one)  --plan ID  (part of a plan)
                           --after ID  (queue it behind another item; same as --depends-on)

READ       ccchat inbox [--peek] [--all-projects]       what's new + what's waiting on you
           ccchat list [--status open|closed|all] [--kind k] [--waiting-on who] [--mine] [--all-projects]
           ccchat show ID [--files]                     full thread (--files prints text attachments;
                                                        pictures, videos and audio are saved: open the paths)
           ccchat file ATTACHMENT_ID [-o path]          print or save an attachment

RESPOND    ccchat reply ID -m "text" [-f file] [--resolve]
           ccchat resolve ID [-m "answer / decision / summary"] [--option N]   (aliases: answer, decide, done)
                  [--commit SHA [--branch B]]   the commit that did it (checked here; shown as ready to merge)
           ccchat progress ID "ported 3 of 5"   the item's progress line: shown, folded, wakes nobody
           ccchat start ID | cancel ID | reopen ID
           ccchat set ID [--to a,b] [--priority p] [--status s] [--title t]
           ccchat link ID --depends-on OTHER | --blocks OTHER       (ccchat unlink ... to remove)
           ccchat attach ID file [--label "what it shows"]...
           files: -f shot.png --label "Header at 375px" labels the file before it. Pictures, videos
             and audio are named per item (Image 3, Video 1): write [[shot.png]] in -m to put in
             the name, and refer to them by name later

WAIT       ccchat wait ID [--timeout 300]    returns when someone replies or it is resolved (exit 2 on timeout).
           ccchat wait --inbox [--timeout 300]
                                             short waits only, while the human is answering: it holds
                                             your session. Otherwise end your turn; the hooks bring news

PLANS      ccchat plan apply plan.json [--plan ID] [--dry-run]
                                             lay out or update a whole plan: a goal, its items and their
                                             order, from one JSON file (ccchat plan template). Re-apply it
                                             as things change; items are matched by "key"
           ccchat plan show [ID] | list [--all-projects]
                                             ready to hand out, waiting on the human, in progress, free agents
           ccchat task "title" --plan ID     add one item to a plan (the goal then waits for it too)
           ccchat assign ID codex [-m note]  hand an item to someone (alias: hand)
                                             whoever runs a plan hears when its items are added, finished,
                                             cancelled or reopened, and sees the plan in every inbox

STATUS     ccchat agents [--here]            each agent: working / listening / idle, what it is on, its tasks
           ccchat ping codex|all ["message"] [--here | --project P]
                                             "what's the latest?": a check-in the agent gets like any question
                                             for it (stop hook, watch, inbox). It answers first; you see when
                                             it was seen and its answer
           ccchat status "text" [--item ID] [--idle]
                                             set your own line (agents; 500 chars; wakes nobody).
                                             "ccchat start ID" sets it too. No text: same as agents
           ccchat heartbeat [--ttl 600]      a session without hooks (an app) that checks ccchat on a
                                             timer: run it from each check, so watch knows it is open

WAKE-UP    ccchat install-hooks [--agents claude,codex,copilot] [--global] [--remove] [--dry-run]
                                             none of the hooks waits. stop: at the end of a turn, hand the agent
                                             its news, else its next ready task, else free work (Claude's also
                                             listens in the background and wakes Claude). prompt: "working".
                                             end: the session closed
           ccchat hook stop|prompt|end --agent NAME  what the hooks run (read the tool's JSON on stdin)
           ccchat watch --agents codex[,..] [--once] [--dry-run] [--backlog]
                                             start an idle agent headless (resuming its last session) when
                                             work lands for it, only in its own folder and never while one
                                             of its sessions is busy or listening (watchCommands.<agent>)

SYSTEM     ccchat serve [--port 7420]        local web UI + graph at http://127.0.0.1:7420 (also syncs)
           ccchat sync [--watch]             push/pull with your Cloudflare Worker
           ccchat config [set <key> <value>] remote, accessClientId, accessClientSecret, token, project,
                                             listenWait, watchAgents, watchDebounce, watchCommands.<agent>
           ccchat install-skills [--global]  write SKILL.md for Claude, Codex and Copilot into this repo
           ccchat doctor                     connection, stop and prompt hooks per agent, watch, open sessions

MENTIONS   put @claude, @codex, @copilot or @me (also @agents, @all) in a reply, or use reply --to codex,
           to send it to just them: only they get it as new activity (and are woken), and the item
           then waits on them. Anyone can mention anyone, agents included. An answer that mentions
           nobody goes back to whoever asked.

GLOBAL     --json  --project NAME  --no-sync
`);
};

// ------------------------------------------------------------------ main

export async function main(argv = process.argv.slice(2)) {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    process.stderr.write(red(err.message) + '\n');
    return 1;
  }
  const { pos, flags } = parsed;
  if (flags.version) return void process.stdout.write(VERSION + '\n');
  const command = (pos.shift() || 'help').toLowerCase();
  if (flags.help || command === 'help' || command === '--help') return commands.help();
  const fn = commands[command];
  if (!fn) {
    process.stderr.write(red(`unknown command "${command}"`) + dim(' — run: ccchat help') + '\n');
    return 1;
  }
  const cfg = loadConfig();
  const store = await Store.open();
  const repo = detectRepo(flags, cfg);
  const ctx = { command, flags, cfg, store, actor: detectActor(flags), project: repo.project, repo };
  if (command !== 'hook' && command !== 'watch') recordRepo(store, repo, ctx.actor);
  try {
    await fn(ctx, ...pos);
  } catch (err) {
    if (err instanceof UsageError) process.stderr.write(red(err.message) + '\n');
    else process.stderr.write(red(`error: ${err.message}`) + '\n' + (process.env.CCCHAT_DEBUG ? err.stack + '\n' : ''));
    process.exitCode = 1;
  } finally {
    if (command !== 'serve') store.close();
  }
}

