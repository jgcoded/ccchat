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
} from '../web/model.js';
import { planEvents, PlanError, PLAN_TEMPLATE } from './plan.js';
import { Store, homeDir } from './store.js';
import { loadConfig, readConfigFile, writeConfig, configPath, CONFIG_KEYS, sync, fetchAttachment, remoteHealth, subscribe } from './remote.js';
import { relevantEvents } from './activity.js';
import {
  HOOK_AGENTS, HOOK_KINDS, DEFAULT_WAIT_SECONDS, adapterFor, parseHookInput, installHook, hookStatus,
} from './hooks.js';
import { presenceFile, writePresence, clearPresence, listPresence, pidAlive, readLock, watchLockFile } from './presence.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

// ------------------------------------------------------------------ args

const ALIAS = { m: 'body', f: 'file', o: 'out', t: 'to', p: 'priority', h: 'help', j: 'json', a: 'as' };
const MULTI = new Set(['file', 'option', 'depends-on', 'blocks', 'tag', 'to']);
const BOOL = new Set([
  'json', 'blocking', 'peek', 'all', 'all-projects', 'watch', 'global', 'no-sync', 'help', 'files',
  'inbox', 'resolve', 'quiet', 'force', 'version', 'mine', 'remove', 'dry-run', 'once', 'backlog', 'idle', 'here',
]);

export function parseArgs(argv) {
  const pos = [];
  const flags = {};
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
    if (MULTI.has(k)) (flags[k] ||= []).push(v);
    else flags[k] = v;
  }
  return { pos, flags };
}

class UsageError extends Error {}

const list = (v) => (v || []).flatMap((x) => String(x).split(',')).map((x) => x.trim().toLowerCase()).filter(Boolean);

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
  return { ...rest, message_count: messages.length, attachments: attachments.map(({ id, name, mime, size }) => ({ id, name, mime, size })) };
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
};
export const mimeFor = (name) => MIME[path.extname(name).toLowerCase()] || 'application/octet-stream';

function readBody(flags) {
  if (flags['body-file']) return fs.readFileSync(flags['body-file'], 'utf8');
  if (flags.body === '-') return fs.readFileSync(0, 'utf8');
  return flags.body ?? '';
}

/** Read --file arguments into attachment rows + events. */
function attachFiles(ctx, itemId, messageId, files, tsBase) {
  const events = [];
  let i = 0;
  for (const f of files || []) {
    const content = fs.readFileSync(f);
    if (content.length > LIMITS.attachment) throw new UsageError(`${f} is ${fmtSize(content.length)}; the limit is ${fmtSize(LIMITS.attachment)}`);
    const id = newAttachmentId();
    const name = path.basename(f);
    const mime = mimeFor(name);
    ctx.store.putAttachment({ id, item_id: itemId, name, mime, size: content.length, content });
    events.push(makeEvent(ctx.actor, 'attachment.add', { id, item_id: itemId, message_id: messageId, name, mime, size: content.length }, tsBase + ++i));
  }
  return events;
}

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
  ctx.store.insertEvents(events);
  await maybeSync(ctx);
  return ctx.store.state();
}

/** A status line for `actor` in this repo (see agent.status in web/model.js). */
function statusEvent(ctx, actor, data, ts = Date.now()) {
  const clean = Object.fromEntries(Object.entries({ project: ctx.project, ...data }).filter(([, v]) => v != null && v !== ''));
  return makeEvent(actor, 'agent.status', clean, ts);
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
  const deps = (flags['depends-on'] || []).flatMap((d) => d.split(',')).map(normalizeId);
  for (const d of deps) getItem(state, d);
  const blocks = (flags.blocks || []).flatMap((d) => d.split(',')).map(normalizeId);
  for (const d of blocks) getItem(state, d);
  const id = newItemId(kind);
  const ts = Date.now();
  const events = [
    makeEvent(actor, 'item.create', {
      id, kind, title, body: readBody(flags), project: plan ? plan.project : ctx.project, branch: ctx.repo.branch, worktree: ctx.repo.worktree, to, priority,
      blocking: !!flags.blocking, options: flags.option || [], tags: [...list(flags.tag), ...(plan ? planTags(plan.id) : [])], depends_on: deps,
    }, ts),
    ...attachFiles(ctx, id, null, flags.file, ts),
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
  const att = attachFiles(ctx, item.id, mid, ctx.flags.file, ts);
  const events = [makeEvent(actor, 'message.add', { id: mid, item_id: item.id, body, attachments: att.map((e) => e.data.id) }, ts), ...att];
  if (ctx.flags.resolve) events.push(makeEvent(actor, 'item.update', { id: item.id, set: { status: 'resolved', resolution: body } }, ts + 50));
  else if (ctx.flags.status) events.push(makeEvent(actor, 'item.update', { id: item.id, set: { status: ctx.flags.status } }, ts + 50));
  const st = await commit(ctx, events);
  const it = st.items.get(item.id);
  const mentions = st.messages.get(mid)?.mentions || [];
  print(ctx, { ok: true, message_id: mid, mentions, item: itemJson(it) },
    `${green('replied')} on ${bold(it.id)}${ctx.flags.resolve ? ' and resolved it' : ''}${mentions.length ? ` (only for ${mentions.join(', ')})` : ''}. ${it.waiting_on.length ? dim('waiting on: ' + it.waiting_on.join(', ')) : ''}`);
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
    lines.push(dim(`To wait for more work: end your turn (the stop hook keeps listening), or: ccchat wait --inbox --as ${actor}`));
  }
  return {
    json: { next: { yours: mine.map((i) => i.id), unblocked: unblocked.map((i) => i.id), told: told } },
    lines,
  };
}

commands.resolve = async (ctx, id, ...rest) => {
  if (!id) throw new UsageError('usage: ccchat resolve <id> [-m "resolution"] [--option N]');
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
  return setFields(ctx, id, set, 'resolve', {
    extra: (it, ts) => finishedStatus(ctx, it, ts),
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
  const deps = [...(ctx.flags['depends-on'] || []), ...(maybeDep ? [maybeDep] : [])].flatMap((d) => d.split(',')).map((d) => getItem(state, d).id);
  const blocks = (ctx.flags.blocks || []).flatMap((d) => d.split(',')).map((d) => getItem(state, d).id);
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
  const all = [...files, ...(ctx.flags.file || [])];
  if (!all.length) throw new UsageError('usage: ccchat attach <id> <file>...');
  const mid = newMessageId();
  const ts = Date.now();
  const att = attachFiles(ctx, item.id, mid, all, ts);
  const body = readBody(ctx.flags) || `Attached ${att.map((e) => e.data.name).join(', ')}`;
  await commit(ctx, [makeEvent(actor, 'message.add', { id: mid, item_id: item.id, body, attachments: att.map((e) => e.data.id) }, ts), ...att]);
  print(ctx, { ok: true, attachments: att.map((e) => e.data) }, att.map((e) => `attached ${bold(e.data.id)} ${e.data.name}`).join('\n'));
};

commands.file = async (ctx, id) => {
  if (!id) throw new UsageError('usage: ccchat file <attachment-id> [-o path]');
  const aid = normalizeId(id);
  let row = ctx.store.getAttachment(aid);
  if (!row?.content) {
    await maybeSync(ctx);
    const meta = ctx.store.state().attachments.get(aid);
    if (!meta) throw new UsageError(`no attachment ${aid}`);
    if (!ctx.cfg.remote) throw new UsageError(`attachment ${aid} content is not on this machine and no remote is configured`);
    const content = await fetchAttachment(ctx.store, ctx.cfg, aid);
    ctx.store.putAttachment({ ...meta, content }, { pushed: true });
    row = ctx.store.getAttachment(aid);
  }
  if (ctx.flags.out) {
    fs.writeFileSync(ctx.flags.out, row.content);
    print(ctx, { ok: true, path: ctx.flags.out }, `wrote ${ctx.flags.out} (${fmtSize(row.content.length)})`);
  } else process.stdout.write(row.content);
};

async function loadAttachmentText(ctx, a) {
  if (!/^(text\/|application\/json)/.test(a.mime) && !/\.(md|txt|json|ya?ml|toml|csv|diff|patch|log)$/i.test(a.name)) return null;
  let row = ctx.store.getAttachment(a.id);
  if (!row?.content && ctx.cfg.remote) {
    try {
      const content = await fetchAttachment(ctx.store, ctx.cfg, a.id);
      ctx.store.putAttachment({ ...a, content }, { pushed: true });
      row = ctx.store.getAttachment(a.id);
    } catch {}
  }
  return row?.content ? row.content.toString('utf8') : null;
}

commands.show = async (ctx, id) => {
  if (!id) throw new UsageError('usage: ccchat show <id> [--files]');
  await maybeSync(ctx);
  const state = ctx.store.state();
  const item = getItem(state, id);
  if (ctx.flags.json) {
    const files = {};
    if (ctx.flags.files) for (const a of item.attachments) files[a.id] = await loadAttachmentText(ctx, a);
    return print(ctx, { item: itemJson(item), messages: item.messages, files });
  }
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
  if (item.attachments.length) out.push('files:\n' + item.attachments.map((a) => `   ${a.id}  ${a.name}  ${dim(fmtSize(a.size) + ' by ' + a.by)}`).join('\n'));
  if (item.body) out.push('\n' + indent(item.body, '  '));
  if (ctx.flags.files) {
    for (const a of item.attachments) {
      const text = await loadAttachmentText(ctx, a);
      out.push(`\n${dim('──── file ' + a.id + ' ' + a.name + ' ────')}\n${text ?? dim('(binary; use: ccchat file ' + a.id + ' -o ' + a.name + ')')}`);
    }
  }
  if (item.messages.length) {
    out.push('\n' + dim('──── thread ────'));
    for (const m of item.messages) {
      if (m.system) {
        out.push(dim(`· ${m.body} (${age(m.ts)} ago)`));
        continue;
      }
      const files = m.attachments.length ? dim(`  [files: ${m.attachments.join(', ')}]`) : '';
      out.push(`${bold(m.author)} ${dim(age(m.ts) + ' ago')}${files}\n${indent(m.body, '  ')}`);
    }
  }
  if (item.closed) out.push('\n' + green(`✓ ${statusLabel(item)} by ${item.resolved_by} ${age(item.resolved_at)} ago`) + (item.resolution ? `: ${item.resolution}` : ''));
  else out.push('\n' + (item.waiting_on.length ? `waiting on: ${bold(item.waiting_on.join(', '))}` : dim('not waiting on anyone')) + (item.is_blocked ? red(`  · blocked by ${item.blocked_by.join(', ')}`) : ''));
  if (!item.attachments.length || ctx.flags.files) {} else out.push(dim(`read files inline with: ccchat show ${item.id} --files`));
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
    case 'message.add': return `${bold(e.actor)}: ${d.body.includes('\n') ? '\n' + indent(d.body, '    ') : d.body}${d.attachments?.length ? dim('  [files: ' + d.attachments.join(', ') + ']') : ''}`;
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
    case 'attachment.add': return `${bold(e.actor)} attached ${d.id} ${d.name} (${fmtSize(d.size)})`;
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
  return { json: { project, agents: agents.map(agentJson) }, text: out.join('\n') };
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
async function waitForActivity(ctx, actor, project, { timeoutMs, pollMs = 5000, onTick } = {}) {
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
      if (Date.now() >= deadline) return null;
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

export function wakeReason(agent, project, inboxText) {
  let body = inboxText;
  if (body.length > MAX_REASON) body = body.slice(0, MAX_REASON) + `\n…(truncated; run: ccchat inbox --peek --as ${agent})`;
  return (
    `ccchat: new activity for you (${agent}) in ${project} arrived while you were idle, so the ccchat stop hook kept your session going. ` +
    `It is your inbox, exactly as \`ccchat inbox --as ${agent}\` would print it; the messages come from the human (me) and the other agents. ` +
    `Act on it now (reply, resolve, or do the work) with the ccchat CLI as usual. ` +
    `When you are done, or are waiting on someone again, just end your turn: the hook keeps listening.\n\n${body}`
  );
}

function hookLog(msg) {
  process.stderr.write(`ccchat hook: ${msg}\n`);
}

commands.hook = async (ctx, sub) => {
  if (sub === 'prompt') return hookPrompt(ctx);
  if (sub !== 'stop') throw new UsageError('usage: ccchat hook stop|prompt --agent claude|codex|copilot [--timeout 600]');
  const emit = claimStdout();
  colorOn = false;
  let out = '{}';
  let waitingFile = null;
  try {
    const agent = String(ctx.flags.agent || '').toLowerCase();
    const adapter = adapterFor(agent);
    out = adapter.allow();
    if (/^(0|off|false|no)$/i.test(process.env.CCCHAT_HOOK || '')) return hookLog('disabled by CCCHAT_HOOK');
    const input = parseHookInput(await readStdin());
    const foreign = adapter.foreign(input);
    if (foreign) return hookLog(`this payload comes from ${foreign}, not ${agent}; letting it stop`);
    const h = adapter.parse(input);
    const cwd = h.cwd && fs.existsSync(h.cwd) ? h.cwd : process.cwd();
    const repo = detectRepo(ctx.flags, ctx.cfg, cwd);
    Object.assign(ctx, { actor: agent, project: repo.project, repo });
    recordRepo(ctx.store, repo, agent, h.sessionId);

    const file = presenceFile(agent, repo.project, h.sessionId || 'unknown');
    const prev = listPresence({ agent, project: repo.project }).find((p) => p.file === file);
    // What the phone's Agents view shows for this session. Written locally; synced while waiting.
    const status = (state, data = {}) => {
      try {
        ctx.store.insertEvents([statusEvent(ctx, agent, { state, session_id: h.sessionId, via: 'hook', ...data })]);
      } catch (err) {
        hookLog(`could not record status: ${err.message}`);
      }
    };
    // Consecutive blocks in this streak. A fresh stop (stop_hook_active false) starts over.
    const streak = h.stopHookActive ? Number(prev?.blocks || 0) : 0;
    if (adapter.blockCap && streak >= adapter.blockCap) {
      clearPresence(file, prev?.pid);
      status('idle');
      syncInBackground(ctx);
      return hookLog(`${agent} ignores more than ${adapter.blockCap} blocks in a row; letting it stop (ccchat watch can pick up from here)`);
    }
    const waitS = Number(ctx.flags.timeout ?? ctx.cfg.hookWait ?? DEFAULT_WAIT_SECONDS);
    if (!(waitS > 0)) {
      status('idle');
      syncInBackground(ctx);
      return hookLog('wait is 0; letting it stop');
    }
    const base = { agent, project: repo.project, cwd, session_id: h.sessionId, event: h.event, blocks: streak, since: Date.now() };
    writePresence(file, { ...base, state: 'waiting' });
    waitingFile = file;
    status('listening', { until: Date.now() + waitS * 1000 });
    let beat = Date.now();
    const activity = await waitForActivity(ctx, agent, repo.project, {
      timeoutMs: waitS * 1000,
      pollMs: 5000,
      onTick: () => {
        if (Date.now() - beat >= 15_000) {
          beat = Date.now();
          writePresence(file, { ...base, state: 'waiting' });
        }
      },
    });
    if (!activity) {
      ctx.store.setMeta(`idle:${agent}|${repo.project}`, Date.now());
      status('idle');
      syncInBackground(ctx);
      return hookLog(`nothing new for ${agent} in ${repo.project} after ${waitS}s; letting it stop`);
    }
    const report = inboxReport(ctx, agent, repo.project, { advance: true, via: 'its stop hook woke it' });
    // The agent is about to work on it: keep the session marked open for `ccchat watch`.
    writePresence(file, { ...base, state: 'working', blocks: streak + 1 });
    waitingFile = null;
    const ids = report.activity.map((a) => a.item.id);
    status('working', { text: `Picking up ${ids.slice(0, 3).join(', ')}${ids.length > 3 ? ` and ${ids.length - 3} more` : ''}`, item_id: ids[0] });
    syncInBackground(ctx);
    out = adapter.block(wakeReason(agent, repo.project, report.text));
    hookLog(`woke ${agent}: ${ids.join(', ')}`);
  } catch (err) {
    hookLog(err instanceof UsageError ? err.message : `error: ${err.message} (letting the agent stop)`);
  } finally {
    if (waitingFile) clearPresence(waitingFile);
    emit(out + '\n');
  }
};

/**
 * `ccchat hook prompt`: you just sent the agent a prompt. Record "working" for the phone and for
 * `ccchat watch` (which then won't start a second run here), and return at once. Prints nothing:
 * Claude Code and Codex add a prompt hook's stdout to your prompt.
 */
async function hookPrompt(ctx) {
  claimStdout();
  colorOn = false;
  try {
    const agent = String(ctx.flags.agent || '').toLowerCase();
    const adapter = adapterFor(agent);
    if (/^(0|off|false|no)$/i.test(process.env.CCCHAT_HOOK || '')) return;
    const input = parseHookInput(await readStdin());
    const foreign = adapter.foreign(input);
    if (foreign) return hookLog(`this payload comes from ${foreign}, not ${agent}; ignoring it`);
    const h = adapter.parse(input);
    const cwd = h.cwd && fs.existsSync(h.cwd) ? h.cwd : process.cwd();
    const repo = detectRepo(ctx.flags, ctx.cfg, cwd);
    Object.assign(ctx, { actor: agent, project: repo.project, repo });
    recordRepo(ctx.store, repo, agent, h.sessionId);
    const now = Date.now();
    writePresence(presenceFile(agent, repo.project, h.sessionId || 'unknown'), {
      agent, project: repo.project, cwd, session_id: h.sessionId, event: 'prompt', blocks: 0, since: now, state: 'working',
    });
    ctx.store.insertEvents([statusEvent(ctx, agent, { state: 'working', session_id: h.sessionId, via: 'prompt' })]);
    syncInBackground(ctx);
  } catch (err) {
    hookLog(err instanceof UsageError ? err.message : `error: ${err.message}`);
  }
}

commands['install-hooks'] = async (ctx) => {
  const agents = ctx.flags.agents ? list([ctx.flags.agents]) : HOOK_AGENTS;
  for (const a of agents) if (!HOOK_AGENTS.includes(a)) throw new UsageError(`--agents: pick from ${HOOK_AGENTS.join(', ')}`);
  const global = !!ctx.flags.global;
  const base = global ? undefined : path.resolve(ctx.flags.dir || ctx.repo.top || '.');
  const waitSeconds = Number(ctx.flags.timeout ?? ctx.cfg.hookWait ?? DEFAULT_WAIT_SECONDS);
  if (!(waitSeconds > 0)) throw new UsageError('--timeout must be a number of seconds > 0');
  // Two hooks per agent: stop (wait for replies) and prompt (report "working" to the phone).
  const results = agents.flatMap((agent) => HOOK_KINDS.map((kind) => {
    try {
      return installHook(agent, { global, base, waitSeconds, kind, remove: !!ctx.flags.remove, dryRun: !!ctx.flags['dry-run'] });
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
    out.push('', yellow('Codex runs a new or changed hook only after you trust it: open codex' + (global ? '' : ' in this repo') + ', run /hooks and approve the ccchat hooks (Stop and UserPromptSubmit).'));
    if (!global) out.push(dim('Codex reads .codex/hooks.json only in projects you have trusted.'));
  }
  if (touched('copilot') && !global) out.push(dim('Copilot runs .github/hooks only in folders you have trusted.'));
  if (touched('claude') && !global) out.push(dim('Copilot CLI also runs Stop hooks from .claude/settings.json; the Claude hook notices and stays out of Copilot\'s way.'));
  if (results.some((r) => r.action === 'added' || r.action === 'updated')) {
    out.push('', `When an agent ends its turn it now waits up to ${waitSeconds}s for new ccchat activity in that repo and continues with it, and it reports working / listening / idle to ccchat (see: ccchat agents). Set CCCHAT_HOOK=off to disable both for one session.`);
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
    if (key) return print(ctx, { [key]: cfg[key] }, String(cfg[key] ?? ''));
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
  // stop and prompt hooks, per agent: repo-level file (this repo) and user-level file
  const base = ctx.repo.top || process.cwd();
  const hooks = {};
  const promptHooks = {};
  for (const kind of HOOK_KINDS) {
    for (const agent of HOOK_AGENTS) {
      const where = hookStatus(agent, { base, kind });
      (kind === 'stop' ? hooks : promptHooks)[agent] = where;
      const ok = where.filter((w) => !w.error);
      const label = ok.length
        ? green('installed') + dim(' (' + ok.map((w) => `${w.global ? 'global' : 'repo'} ${w.file}${w.timeout ? ', ' + w.timeout + 's' : ''}`).join('; ') + ')')
        : yellow('not installed') + dim(` (ccchat install-hooks --agents ${agent}${kind === 'prompt' && hooks[agent]?.some((w) => w.global && !w.error) ? ' --global' : ''})`);
      const errs = where.filter((w) => w.error).map((w) => red(' ' + w.error)).join('');
      out.push(`${agent === HOOK_AGENTS[0] ? (kind === 'stop' ? 'stop hook:' : 'prompt:').padEnd(11) : '           '}${agent.padEnd(8)} ${label}${errs}`);
    }
  }
  const watchAgents = list([ctx.cfg.watchAgents || '']);
  const wl = readLock(watchLockFile());
  const watching = wl && pidAlive(wl.pid);
  out.push(`watch:     ${watching ? green('running') + dim(` (pid ${wl.pid}, for ${(wl.agents || []).join(', ')})`) : dim('not running')}${watchAgents.length ? dim(' · config watchAgents=' + watchAgents.join(',')) : ''}`);
  const sessions = listPresence().filter((p) => p.state);
  for (const p of sessions) {
    const live = p.state === 'waiting' && pidAlive(p.pid);
    out.push(`session:   ${p.agent} ${p.state === 'waiting' ? (live ? green('listening') : dim('interrupted')) : cyan('working')} in ${p.project} ${dim(age(p.heartbeat) + ' ago' + (p.session_id ? ' · ' + p.session_id : ''))}`);
  }
  if (ctx.flags.json) return print(ctx, { version: VERSION, actor: ctx.actor, project: ctx.project, hooks, promptHooks, watch: watching ? wl : null, sessions });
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
           ccchat blocker  "title" [-m details] [--to me]
           ccchat task     "title" --to codex [-m details]          (alias: todo)
           ccchat note     "title" --to all   [-m details]
             common flags: --priority low|normal|high|urgent  --tag x  --body-file x.md  -m -  (read stdin)
                           --blocks ID  (the new item blocks an existing one)  --plan ID  (part of a plan)

READ       ccchat inbox [--peek] [--all-projects]       what's new + what's waiting on you
           ccchat list [--status open|closed|all] [--kind k] [--waiting-on who] [--mine] [--all-projects]
           ccchat show ID [--files]                     full thread (--files prints text attachments)
           ccchat file ATTACHMENT_ID [-o path]          print or save an attachment

RESPOND    ccchat reply ID -m "text" [-f file] [--resolve]
           ccchat resolve ID [-m "answer / decision / summary"] [--option N]   (aliases: answer, decide, done)
           ccchat start ID | cancel ID | reopen ID
           ccchat set ID [--to a,b] [--priority p] [--status s] [--title t]
           ccchat link ID --depends-on OTHER | --blocks OTHER       (ccchat unlink ... to remove)
           ccchat attach ID file...

BLOCK      ccchat wait ID [--timeout 300]    returns when someone replies or it is resolved (exit 2 on timeout)
           ccchat wait --inbox [--timeout 300]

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

WAKE-UP    ccchat install-hooks [--agents claude,codex,copilot] [--global] [--timeout 600] [--remove] [--dry-run]
                                             stop hook: an agent that ends its turn keeps listening for up to
                                             --timeout seconds and continues when activity for it arrives;
                                             prompt hook: reports "working" when you send the agent a prompt
           ccchat hook stop|prompt --agent NAME  what the hooks run (read the tool's JSON on stdin)
           ccchat watch --agents codex[,..] [--once] [--dry-run] [--backlog]
                                             start an agent headless when work lands for it in a repo where
                                             none of its sessions is open (templates: watchCommands.<agent>)

SYSTEM     ccchat serve [--port 7420]        local web UI + graph at http://127.0.0.1:7420 (also syncs)
           ccchat sync [--watch]             push/pull with your Cloudflare Worker
           ccchat config [set <key> <value>] remote, accessClientId, accessClientSecret, token, project,
                                             hookWait, watchAgents, watchDebounce, watchCommands.<agent>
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

