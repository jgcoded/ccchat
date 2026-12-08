#!/usr/bin/env node
// ccchat: a shared chat room + decision tracker for you and your coding agents.

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  KINDS, PRIORITIES, STATUSES, CLOSED, HUMAN, AGENTS, LIMITS,
  newItemId, newMessageId, newAttachmentId, normalizeId, makeEvent,
  filterItems, byImpact, isInvolved, age, statusLabel, expandTo,
} from '../web/model.js';
import { Store, homeDir } from './store.js';
import { loadConfig, readConfigFile, writeConfig, configPath, CONFIG_KEYS, sync, fetchAttachment, remoteHealth } from './remote.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

// ------------------------------------------------------------------ args

const ALIAS = { m: 'body', f: 'file', o: 'out', t: 'to', p: 'priority', h: 'help', j: 'json', a: 'as' };
const MULTI = new Set(['file', 'option', 'depends-on', 'blocks', 'tag', 'to']);
const BOOL = new Set([
  'json', 'blocking', 'peek', 'all', 'all-projects', 'watch', 'global', 'no-sync', 'help', 'files',
  'inbox', 'resolve', 'quiet', 'force', 'version', 'mine',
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

const git = (...args) => {
  try {
    return execFileSync('git', args, { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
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
function detectRepo(flags, cfg) {
  const top = git('rev-parse', '--show-toplevel');
  const branch = top ? git('rev-parse', '--abbrev-ref', 'HEAD') : '';
  let project = flags.project || cfg.project;
  if (!project && top) {
    // use the main checkout's name for worktrees so they share a project
    const common = git('rev-parse', '--path-format=absolute', '--git-common-dir');
    const mainTop = common && path.basename(common) === '.git' ? path.dirname(common) : top;
    project = repoFromRemote(git('remote', 'get-url', 'origin')) || path.basename(mainTop);
  }
  project ||= path.basename(process.cwd());
  return { project, branch: branch && branch !== 'HEAD' ? branch : '', worktree: top ? path.basename(top) : '' };
}

// ------------------------------------------------------------------ output

const isTTY = process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code) => (s) => (isTTY ? `\x1b[${code}m${s}\x1b[0m` : String(s));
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
  if (item.closed) return `${bold(item.id)}  ${KINDS[item.kind].label.padEnd(8)} ${statusColor(item).padEnd(isTTY ? 20 : 11)} ${item.from} → ${to}  ${item.title}${item.resolution ? dim('  → ' + item.resolution.slice(0, 80)) : ''}  ${dim(age(item.last_activity))}`;
  if (item.priority !== 'normal') bits.push(item.priority === 'urgent' || item.priority === 'high' ? red(item.priority) : dim(item.priority));
  if (item.blocking) bits.push(red('blocking'));
  if (item.unblocks) bits.push(magenta(`unblocks ${item.unblocks}`));
  if (item.is_blocked) bits.push(red(`blocked by ${item.blocked_by.join(',')}`));
  if (item.messages.length) bits.push(dim(`${item.messages.length} msg`));
  if (item.waiting_on.length) bits.push(`waiting on ${item.waiting_on.join(',')}`);
  return `${bold(item.id)}  ${KINDS[item.kind].label.padEnd(8)} ${statusColor(item).padEnd(isTTY ? 20 : 11)} ${item.from} → ${to}  ${item.title}${bits.length ? '  ' + dim('(') + bits.join(dim(', ')) + dim(')') : ''}  ${dim(age(item.last_activity))}`;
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
  if (!to.length) to = actor === HUMAN ? ['agents'] : [HUMAN];
  const priority = flags.priority || 'normal';
  if (!PRIORITIES.includes(priority)) throw new UsageError(`--priority must be one of ${PRIORITIES.join(', ')}`);
  await maybeSync(ctx);
  const state = ctx.store.state();
  const deps = (flags['depends-on'] || []).flatMap((d) => d.split(',')).map(normalizeId);
  for (const d of deps) getItem(state, d);
  const blocks = (flags.blocks || []).flatMap((d) => d.split(',')).map(normalizeId);
  for (const d of blocks) getItem(state, d);
  const id = newItemId(kind);
  const ts = Date.now();
  const events = [
    makeEvent(actor, 'item.create', {
      id, kind, title, body: readBody(flags), project: ctx.project, branch: ctx.repo.branch, worktree: ctx.repo.worktree, to, priority,
      blocking: !!flags.blocking, options: flags.option || [], tags: list(flags.tag), depends_on: deps,
    }, ts),
    ...attachFiles(ctx, id, null, flags.file, ts),
    ...blocks.map((b, i) => makeEvent(actor, 'edge.add', { from: b, to: id, type: 'depends_on' }, ts + 100 + i)),
  ];
  const st = await commit(ctx, events);
  const item = st.items.get(id);
  const synced = ctx.cfg.remote ? (ctx.store.unpushedEvents(1).length ? ' (queued; will sync later)' : ' (synced)') : '';
  print(ctx, { ok: true, item: itemJson(item) }, [
    `${green('created')} ${bold(id)} ${KINDS[kind].label.toLowerCase()} → ${to.join(', ')}${synced}`,
    item.waiting_on.length ? dim(`waiting on: ${item.waiting_on.join(', ')}`) : '',
    actor !== HUMAN && to.includes(HUMAN) ? dim(`To block until answered: ccchat wait ${id} --as ${actor}`) : '',
  ].filter(Boolean).join('\n'));
}

commands.reply = async (ctx, id, ...rest) => {
  const actor = requireActor(ctx);
  if (!id) throw new UsageError('usage: ccchat reply <id> -m "message" [-f file] [--resolve]');
  await maybeSync(ctx);
  const item = getItem(ctx.store.state(), id);
  const body = (readBody(ctx.flags) || rest.join(' ')).trim();
  if (!body && !ctx.flags.file) throw new UsageError('reply needs a message: -m "..." or --body-file path');
  const mid = newMessageId();
  const ts = Date.now();
  const att = attachFiles(ctx, item.id, mid, ctx.flags.file, ts);
  const events = [makeEvent(actor, 'message.add', { id: mid, item_id: item.id, body, attachments: att.map((e) => e.data.id) }, ts), ...att];
  if (ctx.flags.resolve) events.push(makeEvent(actor, 'item.update', { id: item.id, set: { status: 'resolved', resolution: body } }, ts + 50));
  else if (ctx.flags.status) events.push(makeEvent(actor, 'item.update', { id: item.id, set: { status: ctx.flags.status } }, ts + 50));
  const st = await commit(ctx, events);
  const it = st.items.get(item.id);
  print(ctx, { ok: true, message_id: mid, item: itemJson(it) },
    `${green('replied')} on ${bold(it.id)}${ctx.flags.resolve ? ' and resolved it' : ''}. ${it.waiting_on.length ? dim('waiting on: ' + it.waiting_on.join(', ')) : ''}`);
};
commands.comment = commands.reply;
commands.say = commands.reply;

async function setFields(ctx, id, set, verb) {
  const actor = requireActor(ctx);
  if (!id) throw new UsageError(`usage: ccchat ${verb} <id>`);
  await maybeSync(ctx);
  const item = getItem(ctx.store.state(), id);
  const ts = Date.now();
  const events = [];
  const body = readBody(ctx.flags);
  if (body && verb !== 'resolve') events.push(makeEvent(actor, 'message.add', { id: newMessageId(), item_id: item.id, body }, ts));
  events.push(makeEvent(actor, 'item.update', { id: item.id, set }, ts + 1));
  const st = await commit(ctx, events);
  const it = st.items.get(item.id);
  print(ctx, { ok: true, item: itemJson(it) }, `${bold(it.id)} → ${statusColor(it)}${it.resolution ? ': ' + it.resolution : ''}`);
  return it;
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
  return setFields(ctx, id, set, 'resolve');
};
commands.answer = commands.resolve;
commands.done = commands.resolve;
commands.decide = commands.resolve;
commands.cancel = (ctx, id) => setFields(ctx, id, { status: 'cancelled' }, 'cancel');
commands.reopen = (ctx, id) => setFields(ctx, id, { status: 'open', resolution: null, chosen_option: null }, 'reopen');
commands.start = (ctx, id) => setFields(ctx, id, { status: 'in_progress' }, 'start');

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

function relevantEvents(ctx, state, actor, since) {
  // New activity since `since` (local rowid) that involves `actor` and wasn't written by them.
  const events = ctx.store.eventsSince(since, 100000).filter((e) => e.actor !== actor);
  const byItem = new Map();
  for (const e of events) {
    const itemId = e.data.item_id || e.data.id || e.data.from;
    const item = state.items.get(itemId);
    if (!item) continue;
    const targets = [item];
    // Resolving something unblocks its dependents: tell the people on those.
    if (e.type === 'item.update' && CLOSED.has(e.data.set?.status)) {
      for (const dep of item.dependents) targets.push(state.items.get(dep));
    }
    for (const t of targets) {
      if (!ctx.flags['all-projects'] && t.project !== ctx.project) continue;
      if (!isInvolved(t, actor, state.actors)) continue;
      if (!byItem.has(t.id)) byItem.set(t.id, { item: t, events: [] });
      byItem.get(t.id).events.push(t === item ? e : { ...e, _via: item.id });
    }
  }
  return [...byItem.values()];
}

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
      return `${bold(e.actor)} updated ${Object.entries(s).map(([k, v]) => `${k}=${Array.isArray(v) ? v.join(',') : v}`).join(' ')}`;
    }
    case 'edge.add': return `${bold(e.actor)} linked ${d.from} → depends on ${d.to}`;
    case 'edge.remove': return `${bold(e.actor)} unlinked ${d.from} from ${d.to}`;
    case 'attachment.add': return `${bold(e.actor)} attached ${d.id} ${d.name} (${fmtSize(d.size)})`;
  }
  return e.type;
}

commands.inbox = async (ctx) => {
  const actor = requireActor(ctx);
  await maybeSync(ctx);
  const state = ctx.store.state();
  const project = ctx.flags['all-projects'] ? '*' : ctx.project;
  const cursor = ctx.store.getCursor(actor);
  const waiting = filterItems(state, { project, waitingOn: actor }).sort(byImpact);
  const activity = relevantEvents(ctx, state, actor, cursor);
  const max = ctx.store.maxRowid();
  if (!ctx.flags.peek) ctx.store.setCursor(actor, max);
  if (ctx.flags.json) {
    return print(ctx, {
      actor, project,
      waiting_on_you: waiting.map(itemJson),
      new_activity: activity.map(({ item, events }) => ({ item: itemJson(item), events: events.map(({ _rowid, ...e }) => e) })),
    });
  }
  const out = [];
  out.push(bold(`Inbox for ${actor}`) + dim(` · project ${project === '*' ? 'all' : project}`));
  if (activity.length) {
    out.push('\n' + bold(`New since last check (${activity.reduce((n, a) => n + a.events.length, 0)})`));
    for (const { item, events } of activity) {
      out.push(`\n${bold(item.id)} ${item.title} ${dim('[' + statusLabel(item) + ']')}`);
      for (const e of events) out.push(indent(describeEvent(e, state), '  '));
    }
  }
  out.push('\n' + bold(`Waiting on you (${waiting.length})`));
  out.push(waiting.length ? waiting.map((i) => line(i, state)).join('\n') : dim('  nothing'));
  if (project !== '*') {
    const elsewhere = filterItems(state, { waitingOn: actor }).filter((i) => i.project !== project);
    if (elsewhere.length) {
      const per = {};
      for (const i of elsewhere) per[i.project] = (per[i.project] || 0) + 1;
      out.push(dim(`\nAlso waiting on you in other repos: ${Object.entries(per).map(([p, n]) => `${p} (${n})`).join(', ')}. See them with --all-projects.`));
    }
  }
  if (!activity.length && !waiting.length) out.push(dim('\nAll clear.'));
  else out.push(dim(`\nOpen any item with: ccchat show <id>${actor !== HUMAN ? ' --as ' + actor : ''}`));
  print(ctx, null, out.join('\n'));
};

commands.wait = async (ctx, id) => {
  const actor = requireActor(ctx);
  const timeout = Number(ctx.flags.timeout ?? 300) * 1000;
  const interval = Math.max(1, Number(ctx.flags.interval ?? (ctx.cfg.remote ? 5 : 2))) * 1000;
  const forInbox = ctx.flags.inbox || !id;
  await maybeSync(ctx);
  let state = ctx.store.state();
  const item = forInbox ? null : getItem(state, id);
  const start = forInbox ? ctx.store.getCursor(actor) : ctx.store.maxRowid();
  const deadline = Date.now() + timeout;
  if (!ctx.flags.json && !ctx.flags.quiet) {
    process.stderr.write(dim(`waiting ${forInbox ? 'for anything new for ' + actor : 'on ' + item.id} (timeout ${timeout / 1000}s)...\n`));
  }
  for (;;) {
    if (item) {
      const it = state.items.get(item.id);
      const fresh = relevantEvents({ ...ctx, flags: { ...ctx.flags, 'all-projects': true } }, state, actor, start).find((a) => a.item.id === item.id);
      if (it.closed || fresh) {
        if (ctx.flags.json) return print(ctx, { done: it.closed, item: itemJson(it), events: fresh?.events || [] });
        const out = [`${bold(it.id)} ${it.title} → ${statusColor(it)}`];
        for (const e of fresh?.events || []) out.push(indent(describeEvent(e, state), '  '));
        if (it.closed && it.resolution) out.push(green(`resolution: ${it.resolution}`));
        out.push(dim('next: ' + nextSteps(it, actor).join('  |  ')));
        return print(ctx, null, out.join('\n'));
      }
    } else {
      if (relevantEvents(ctx, state, actor, start).length) return commands.inbox(ctx);
    }
    if (Date.now() >= deadline) {
      print(ctx, { done: false, timeout: true }, `${yellow('still waiting')} — nothing yet after ${timeout / 1000}s. Run the same command again to keep waiting.`);
      process.exitCode = 2;
      return;
    }
    await new Promise((r) => setTimeout(r, interval));
    await maybeSync(ctx);
    ctx.store._state = null;
    state = ctx.store.state();
  }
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
  if (sub === 'set') {
    if (!key || !(key in CONFIG_KEYS)) throw new UsageError(`usage: ccchat config set <${Object.keys(CONFIG_KEYS).join('|')}> <value>`);
    cfg[key] = rest.join(' ');
    writeConfig(cfg);
    return print(ctx, { ok: true }, `set ${key}`);
  }
  if (sub === 'unset') {
    delete cfg[key];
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
  print(ctx, null, out.join('\n'));
};
commands.whoami = commands.doctor;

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
                           --blocks ID  (the new item blocks an existing one)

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

SYSTEM     ccchat serve [--port 7420]        local web UI + graph at http://127.0.0.1:7420 (also syncs)
           ccchat sync [--watch]             push/pull with your Cloudflare Worker
           ccchat config [set <key> <value>] remote, accessClientId, accessClientSecret, token, project
           ccchat install-skills [--global]  write SKILL.md for Claude, Codex and Copilot into this repo
           ccchat doctor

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

