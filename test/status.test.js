// Agent status: what each agent is doing (agent.status lines, written by the hooks, `ccchat status`,
// `ccchat start` and `ccchat watch`) next to the work it owns, for `ccchat agents` and the phone.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { buildState, makeEvent, validateEvent, agentStatus, agentNames, STALE_MS } from '../web/model.js';
import { Store } from '../cli/store.js';
import { sync } from '../cli/remote.js';
import { relevantEvents } from '../cli/activity.js';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'ccchat.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ccchat-status-'));
const run = promisify(execFile);
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDECODE|AI_AGENT|CCCHAT_|CODEX_|COPILOT_)/.test(k)));
const ev = (actor, type, data, ts) => makeEvent(actor, type, data, ts);

after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

function gitRepo(dir, remote = 'git@github.com:acme/wake.git') {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['remote', 'add', 'origin', remote], { cwd: dir });
  return dir;
}
const env = (home) => ({ ...baseEnv, CCCHAT_HOME: home, NO_COLOR: '1' });
const cc = async (home, args, cwd) => (await run(process.execPath, [BIN, ...args], { env: env(home), cwd })).stdout;
const ccJson = async (home, args, cwd) => JSON.parse(await cc(home, [...args, '--json'], cwd));

/** Run `ccchat hook prompt` the way a tool does: JSON on stdin, everything on stdout goes into the prompt. */
function promptHook(home, agent, payload) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, 'hook', 'prompt', '--agent', agent], { cwd: tmp, env: env(home) });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('close', (code) => resolve({ code, out, err }));
    child.stdin.end(JSON.stringify(payload));
  });
}

// ------------------------------------------------------------------ model

test('agent.status: validation', () => {
  assert.equal(validateEvent(ev('claude', 'agent.status', { state: 'working', project: 'p', text: 'x', item_id: 'T-AAAAA', until: 5 }, 1)), null);
  assert.match(validateEvent(ev('claude', 'agent.status', { state: 'napping' }, 1)), /state must be one of working, listening, idle/);
  assert.match(validateEvent(ev('claude', 'agent.status', { state: 'working', text: 'x'.repeat(501) }, 1)), /too long/);
  assert.match(validateEvent(ev('claude', 'agent.status', { state: 'listening', until: 'soon' }, 1)), /until/);
});

test('agentStatus: its state, what it is on, what it owns, what it asked you', () => {
  const T = 1000;
  const events = [
    ev('me', 'item.create', { id: 'T-AAAAA', kind: 'task', title: 'Build it', to: ['claude'], project: 'acme/app' }, T),
    ev('me', 'item.create', { id: 'T-BBBBB', kind: 'task', title: 'Then this', to: ['claude'], project: 'acme/app' }, T + 1),
    ev('claude', 'item.update', { id: 'T-AAAAA', set: { status: 'in_progress' } }, T + 2),
    ev('codex', 'item.create', { id: 'Q-CCCCC', kind: 'question', title: 'Port?', to: ['claude'], project: 'acme/app' }, T + 3),
    ev('claude', 'item.create', { id: 'D-DDDDD', kind: 'decision', title: 'Push?', to: ['me'], options: ['yes', 'no'], project: 'acme/app' }, T + 4),
    ev('me', 'item.create', { id: 'T-EEEEE', kind: 'task', title: 'Other repo', to: ['claude'], project: 'acme/other' }, T + 5),
    ev('claude', 'agent.status', { state: 'working', project: 'acme/app', text: 'Wiring the API', item_id: 'T-AAAAA' }, T + 10),
    ev('claude', 'agent.status', { state: 'listening', project: 'acme/other', until: T + 100 }, T + 11),
  ];
  const st = buildState(events);
  const a = agentStatus(st, 'claude', { now: T + 20 });
  assert.equal(a.state, 'working');
  assert.equal(a.text, 'Wiring the API');
  assert.equal(a.project, 'acme/app');
  assert.equal(a.focus.id, 'T-AAAAA');
  assert.deepEqual(a.doing.map((i) => i.id), ['T-AAAAA']);
  assert.deepEqual(a.next.map((i) => i.id).sort(), ['T-BBBBB', 'T-EEEEE']);
  assert.deepEqual(a.asked.map((i) => i.id), ['Q-CCCCC']);
  assert.deepEqual(a.needsYou.map((i) => i.id), ['D-DDDDD']);
  assert.deepEqual(a.sessions.map((s) => [s.project, s.state]), [['acme/app', 'working'], ['acme/other', 'listening']]);
  assert.deepEqual([a.recent[0].what, a.recent[0].item.id], ['opened', 'D-DDDDD']);
  assert.equal(a.stale, false);

  // one repo only
  const other = agentStatus(st, 'claude', { project: 'acme/other', now: T + 20 });
  assert.equal(other.state, 'listening');
  assert.deepEqual(other.doing, []);
  assert.deepEqual(other.next.map((i) => i.id), ['T-EEEEE']);
  assert.deepEqual(other.elsewhere.map((s) => [s.project, s.state]), [['acme/app', 'working']]);
  assert.deepEqual(a.elsewhere, []);
  // "listening" lapses into "idle" once the stop hook stopped waiting
  const later = agentStatus(st, 'claude', { project: 'acme/other', now: T + 200 });
  assert.deepEqual([later.state, later.since], ['idle', T + 100]);
  // "working" with no news from it for hours gets flagged (its last event was the T + 11 line)
  assert.equal(agentStatus(st, 'claude', { now: T + 11 + STALE_MS }).stale, false);
  assert.equal(agentStatus(st, 'claude', { now: T + 11 + STALE_MS + 1 }).stale, true);
  // the newest line wins and stands on its own (no text carried over); the focus falls back to its in-progress work
  const st2 = buildState([...events, ev('claude', 'agent.status', { state: 'idle', project: 'acme/app' }, T + 30)]);
  const idle = agentStatus(st2, 'claude', { project: 'acme/app', now: T + 40 });
  assert.deepEqual([idle.state, idle.text, idle.focus.id], ['idle', '', 'T-AAAAA']);
  // someone who never said anything
  assert.equal(agentStatus(st, 'copilot', { now: T }).state, 'unknown');
  assert.ok(agentNames(st).includes('copilot') && !agentNames(st).includes('me'));
});

// ------------------------------------------------------------------ store + sync

test('status lines are never news; the store keeps only the newest per agent and repo', async () => {
  const store = await Store.open(path.join(tmp, 'store'));
  try {
    store.insertEvents([ev('me', 'item.create', { id: 'Q-AAAAA', kind: 'question', title: '?', to: ['claude'], project: 'p' }, 1)]);
    const created = store.maxRowid();
    const s1 = ev('codex', 'agent.status', { state: 'working', project: 'p', item_id: 'Q-AAAAA' }, 10);
    const q = ev('codex', 'agent.status', { state: 'idle', project: 'q' }, 15);
    const s2 = ev('codex', 'agent.status', { state: 'listening', project: 'p' }, 20);
    store.insertEvents([s1, q]);
    store.insertEvents([s2]);
    const statusIds = () => store.allEvents().filter((e) => e.type === 'agent.status').map((e) => e.id).sort();
    assert.deepEqual(statusIds(), [q.id, s2.id].sort());
    // a late line that is older than the newest: kept (the newest row is never deleted), but it doesn't win
    const late = ev('codex', 'agent.status', { state: 'working', project: 'p' }, 5);
    store.insertEvents([late], { pushed: true });
    assert.ok(statusIds().includes(late.id));
    store._state = null;
    assert.equal(agentStatus(store.state(), 'codex', { project: 'p', now: 30 }).state, 'listening');
    // nothing after the question is news for claude, though s1 named the question
    assert.deepEqual(relevantEvents(store, store.state(), 'claude', created), []);
    // a newer ccchat's event types arrive from the remote: kept and ignored, not a failed sync
    store.insertEvents([{ id: 'e-future-1', ts: 40, actor: 'codex', type: 'agent.mood', data: { mood: 'fine' } }], { pushed: true });
    assert.throws(() => store.insertEvents([{ id: 'e-future-2', ts: 41, actor: 'codex', type: 'agent.mood', data: {} }]), /unknown event type/);
  } finally {
    store.close();
  }
});

test('sync: a Worker deployed before agent status still gets everything else', async () => {
  // Stands in for the old Worker: one unknown event type and it refuses the whole batch.
  const got = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const send = (code, obj) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (req.method === 'POST' && req.url === '/api/events') {
      const { events } = JSON.parse(body);
      const bad = events.find((e) => e.type === 'agent.status');
      if (bad) return send(400, { error: `${bad.id}: unknown event type "${bad.type}"` });
      got.push(...events);
      return send(200, { inserted: events.length, last_seq: got.length });
    }
    if (req.method === 'GET' && req.url.startsWith('/api/events')) return send(200, { events: [], last_seq: 0 });
    send(404, { error: 'not found' });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const store = await Store.open(path.join(tmp, 'sync'));
  try {
    store.insertEvents([
      ev('claude', 'item.create', { id: 'N-AAAAA', kind: 'note', title: 'hello', project: 'p' }, 1),
      ev('claude', 'agent.status', { state: 'working', project: 'p' }, 2),
      ev('claude', 'message.add', { id: 'M-AAAAAAAA', item_id: 'N-AAAAA', body: 'hi' }, 3),
    ]);
    const r = await sync(store, { remote: `http://127.0.0.1:${server.address().port}`, autoSync: true });
    assert.deepEqual(got.map((e) => e.type), ['item.create', 'message.add']);
    assert.equal(r.pushedEvents, 2);
    assert.equal(store.unpushedEvents().length, 0);
  } finally {
    store.close();
    server.close();
  }
});

// ------------------------------------------------------------------ CLI

test('CLI: start and status set the line, agents shows it; the human has none', async () => {
  const home = path.join(tmp, 'cli');
  const repo = gitRepo(path.join(tmp, 'cli-repo'));
  const t = (await ccJson(home, ['todo', 'Ship the status view', '--to', 'claude', '--as', 'me'], repo)).item.id;
  await cc(home, ['start', t, '--as', 'claude'], repo);
  let claude = (await ccJson(home, ['agents', '--as', 'me'], repo)).agents.find((a) => a.actor === 'claude');
  assert.deepEqual([claude.state, claude.focus.id, claude.project, claude.via], ['working', t, 'acme/wake', 'cli']);
  assert.deepEqual(claude.doing.map((i) => i.id), [t]);

  const set = await ccJson(home, ['status', 'Writing tests', '--item', t.toLowerCase(), '--as', 'claude'], repo);
  assert.deepEqual([set.status.state, set.status.text, set.status.item_id], ['working', 'Writing tests', t]);
  const text = await cc(home, ['agents', '--here', '--as', 'codex'], repo);
  assert.match(text, /claude\s+● Working · \d+s · Writing tests/);
  assert.match(text, new RegExp(`doing\\s+${t} Ship the status view`));
  assert.match(text, /copilot\s+· No status yet · never seen/);

  await cc(home, ['status', '--idle', 'Waiting for CI', '--as', 'claude'], repo);
  claude = (await ccJson(home, ['status', '--as', 'me'], repo)).agents.find((a) => a.actor === 'claude'); // no text: shows everyone
  assert.deepEqual([claude.state, claude.text], ['idle', 'Waiting for CI']);

  await assert.rejects(run(process.execPath, [BIN, 'status', 'away', '--as', 'me'], { env: env(home), cwd: repo }), (err) => /status lines are for agents/.test(err.stderr));
});

test('hook prompt: prints nothing, marks the agent working, keeps the prompt text off the record', async () => {
  const home = path.join(tmp, 'prompt');
  const repo = gitRepo(path.join(tmp, 'prompt-repo'));
  const p = await promptHook(home, 'codex', { session_id: 's1', turn_id: 't1', cwd: repo, hook_event_name: 'UserPromptSubmit', prompt: 'my secret plan' });
  assert.deepEqual([p.code, p.out], [0, '']);
  // Copilot runs the Claude hooks in .claude/settings.json too: that one isn't Claude's
  const cp = await promptHook(home, 'claude', { session_id: 's2', cwd: repo, hook_event_name: 'UserPromptSubmit', timestamp: '2026-12-08T10:00:00Z', prompt: 'x' });
  assert.deepEqual([cp.code, cp.out], [0, '']);
  assert.match(cp.err, /comes from copilot/);
  // Copilot's own camelCase payload
  const co = await promptHook(home, 'copilot', { sessionId: 's3', timestamp: 1765188000000, cwd: repo, prompt: 'y' });
  assert.deepEqual([co.code, co.out], [0, '']);

  const agents = (await ccJson(home, ['agents', '--here', '--as', 'me'], repo)).agents;
  const by = Object.fromEntries(agents.map((a) => [a.actor, a]));
  assert.deepEqual([by.codex.state, by.codex.via, by.codex.sessions[0].session_id], ['working', 'prompt', 's1']);
  assert.equal(by.copilot.state, 'working');
  assert.equal(by.claude.state, 'unknown');
  // `ccchat watch` sees the session as busy, so it won't start a second run there
  const presence = fs.readdirSync(path.join(home, 'sessions'));
  assert.ok(presence.some((n) => n.startsWith('codex@acme_wake@s1')), presence.join());
  // the prompt itself is never stored or synced
  const store = await Store.open(home);
  try {
    assert.ok(!store.allEvents().some((e) => JSON.stringify(e).includes('secret')));
  } finally {
    store.close();
  }
});
