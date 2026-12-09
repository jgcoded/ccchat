// Keeping several fronts moving: an agent that ends its turn is handed its next ready task (or
// free plan work) instead of sitting idle while one task waits on an answer; progress lines that
// wake nobody; `resolve --commit`; `--after` queues; the duplicate-question guard; look decisions;
// heartbeats for sessions without hooks; and the board's branch / commit / "waiting on you".
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { buildState, makeEvent, validateEvent, similarItems, messageIsFor } from '../web/model.js';
import { nextWork } from '../cli/ccchat.js';
import { openSession } from '../cli/presence.js';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'ccchat.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ccchat-pipe-'));
const run = promisify(execFile);
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDECODE|AI_AGENT|CCCHAT_|CODEX_|COPILOT_)/.test(k)));
const ev = (actor, type, data, ts) => makeEvent(actor, type, data, ts);

after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

function gitRepo(dir, remote = 'git@github.com:acme/pipe.git') {
  fs.mkdirSync(dir, { recursive: true });
  const git = (...a) => execFileSync('git', a, { cwd: dir, stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  git('remote', 'add', 'origin', remote);
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 'T');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n');
  git('add', '.');
  git('commit', '-q', '-m', 'Add the port setting');
  return dir;
}
const env = (home, extra = {}) => ({ ...baseEnv, CCCHAT_HOME: home, NO_COLOR: '1', ...extra });
const cc = async (home, args, cwd, extra) => (await run(process.execPath, [BIN, ...args], { env: env(home, extra), cwd })).stdout;
const ccJson = async (home, args, cwd, extra) => JSON.parse(await cc(home, [...args, '--json'], cwd, extra));
const ccFail = async (home, args, cwd) => {
  try {
    await run(process.execPath, [BIN, ...args], { env: env(home), cwd });
  } catch (err) {
    return err.stderr;
  }
  assert.fail(`expected ccchat ${args.join(' ')} to fail`);
};
function stopHook(home, agent, payload) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, 'hook', 'stop', '--agent', agent], { cwd: tmp, env: env(home) });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('close', (code) => resolve({ code, out, err, json: JSON.parse(out) }));
    child.stdin.end(JSON.stringify(payload));
  });
}
const codexStop = (cwd, session, extra = {}) => ({ session_id: session, turn_id: 't', cwd, hook_event_name: 'Stop', stop_hook_active: false, ...extra });

// ------------------------------------------------------------------ nextWork (unit)

const P = 'acme/app';
function board(extra = []) {
  return buildState([
    ev('me', 'item.create', { id: 'T-AAAAA', kind: 'task', title: 'Port the login page', to: ['claude'], project: P }, 1),
    ev('claude', 'item.update', { id: 'T-AAAAA', set: { status: 'in_progress' } }, 2),
    ev('claude', 'item.create', { id: 'D-BBBBB', kind: 'decision', title: 'Which auth library?', to: ['me'], project: P, blocks: ['T-AAAAA'] }, 3),
    ev('me', 'item.create', { id: 'T-CCCCC', kind: 'task', title: 'Write the README', to: ['claude'], project: P, priority: 'low' }, 4),
    ev('me', 'item.create', { id: 'T-DDDDD', kind: 'task', title: 'Fix the flaky test', to: ['claude'], project: P, priority: 'high' }, 5),
    ev('me', 'item.create', { id: 'T-EEEEE', kind: 'task', title: 'After the login', to: ['claude'], project: P, depends_on: ['T-AAAAA'] }, 6),
    ...extra,
  ]);
}

test('nextWork: while one task waits on an answer, the agent moves on to its next ready task', () => {
  const w = nextWork(board(), 'claude', P);
  assert.equal(w.why, 'queue');
  assert.equal(w.item.id, 'T-DDDDD', 'high priority first; T-EEEEE waits on T-AAAAA');
  assert.deepEqual(w.doing.map((i) => i.id), ['T-AAAAA']);
  // each task is offered once
  assert.equal(nextWork(board(), 'claude', P, { offered: (id) => id === 'T-DDDDD' }).item.id, 'T-CCCCC');
  assert.equal(nextWork(board(), 'claude', P, { offered: () => true }), null);
  // other agents' tasks and other projects are not its work
  assert.equal(nextWork(board(), 'codex', P), null);
  assert.equal(nextWork(board(), 'claude', 'other/repo'), null);
});

test('nextWork: free plan work nobody was handed, for an agent with nothing of its own', () => {
  const plan = [
    ev('claude', 'item.create', { id: 'T-PLAN1', kind: 'task', title: 'Ship v2', project: P, tags: ['plan'] }, 10),
    ev('claude', 'item.create', { id: 'T-FREE1', kind: 'task', title: 'Translate the strings', project: P, tags: ['plan:T-PLAN1'] }, 11),
    ev('claude', 'item.create', { id: 'T-TAKEN', kind: 'task', title: 'Codex: port the API', to: ['copilot'], project: P, tags: ['plan:T-PLAN1'] }, 12),
  ];
  const w = nextWork(board(plan), 'codex', P);
  assert.deepEqual([w.why, w.item.id], ['free', 'T-FREE1']);
  // the plan's own lead gets it as its own queue (it owns what it didn't hand out)
  assert.equal(nextWork(board(plan), 'claude', P).why, 'queue');
});

test('nextWork: after a turn of yours in which it neither finished a task nor asked you anything, nothing is pushed', () => {
  const st = board();
  assert.equal(nextWork(st, 'claude', P, { since: 100, humanTurn: true }), null);
  // it asked you something in that turn: it is waiting on you, so it moves on
  assert.equal(nextWork(st, 'claude', P, { since: 3, humanTurn: true }).item.id, 'T-DDDDD');
  // it finished a task in that turn
  const done = board([ev('claude', 'item.update', { id: 'T-CCCCC', set: { status: 'resolved', resolution: 'done' } }, 200)]);
  assert.equal(nextWork(done, 'claude', P, { since: 150, humanTurn: true }).item.id, 'T-DDDDD');
});

test('hook stop: an agent whose task waits on you is handed its next ready task, once', async () => {
  const home = path.join(tmp, 'h-next');
  const repo = gitRepo(path.join(tmp, 'next-repo'));
  const t1 = (await ccJson(home, ['task', 'Port the login page', '--to', 'codex', '--as', 'me'], repo)).item.id;
  const t2 = (await ccJson(home, ['task', 'Fix the flaky test', '--to', 'codex', '--as', 'me'], repo)).item.id;
  await cc(home, ['start', t1, '--as', 'codex'], repo);
  await cc(home, ['decision', 'Which auth library?', '--option', 'a', '--option', 'b', '--to', 'me', '--blocks', t1, '--as', 'codex'], repo);
  await cc(home, ['inbox', '--as', 'codex'], repo); // it has read its news
  const r = await stopHook(home, 'codex', codexStop(repo, 's1'));
  assert.equal(r.json.decision, 'block', r.err);
  assert.match(r.json.reason, new RegExp(`next in your queue in acme/pipe: ${t2} Fix the flaky test`));
  assert.match(r.json.reason, new RegExp(`\\(${t1} stays in progress; ccchat brings you its answers when they come\\.\\)`));
  assert.match(r.json.reason, new RegExp(`ccchat start ${t2} --as codex`));
  const st = (await ccJson(home, ['agents', '--here', '--as', 'me'], repo)).agents.find((a) => a.actor === 'codex');
  assert.deepEqual([st.state, st.text], ['working', `Next in its queue: ${t2}`]);
  // it declined (or ignored) it: not offered again; nothing else is ready, so it stops
  const again = await stopHook(home, 'codex', codexStop(repo, 's1', { stop_hook_active: true }));
  assert.deepEqual(again.json, {}, again.err);
});

// ------------------------------------------------------------------ progress

test('progress: the item shows it, the thread folds it, and it wakes nobody', async () => {
  const home = path.join(tmp, 'h-progress');
  const repo = gitRepo(path.join(tmp, 'progress-repo'));
  const t = (await ccJson(home, ['task', 'Port five pages', '--to', 'codex', '--as', 'claude'], repo)).item.id;
  await cc(home, ['inbox', '--as', 'claude'], repo); // claude has read everything so far
  for (let n = 1; n <= 5; n++) await cc(home, ['progress', t, `ported ${n} of 5`, '--as', 'codex'], repo);
  const shown = await ccJson(home, ['show', t, '--as', 'me'], repo);
  assert.deepEqual(shown.item.progress && [shown.item.progress.by, shown.item.progress.text], ['codex', 'ported 5 of 5']);
  assert.deepEqual(shown.item.waiting_on, ['codex'], 'progress does not pass the turn');
  assert.equal(shown.messages.filter((m) => m.progress).length, 5);
  // claude (who asked for it) gets no news from it
  assert.equal((await ccJson(home, ['inbox', '--as', 'claude', '--peek'], repo)).new_activity.length, 0);
  const text = await cc(home, ['show', t, '--as', 'me'], repo);
  assert.match(text, /progress: +ported 5 of 5/);
  assert.match(text, /2 earlier progress updates/);
  assert.doesNotMatch(text, /ported 2 of 5/);
  assert.match(await cc(home, ['show', t, '--all', '--as', 'me'], repo), /ported 1 of 5/);
  // the agent's status line follows it
  const st = (await ccJson(home, ['agents', '--here', '--as', 'me'], repo)).agents.find((a) => a.actor === 'codex');
  assert.equal(st.text, `${t}: ported 5 of 5`);
  assert.match(await ccFail(home, ['progress', t, '--as', 'codex'], repo), /usage: ccchat progress/);
});

test('model: progress and commit fields are checked; progress is for nobody', () => {
  assert.match(validateEvent(ev('codex', 'message.add', { id: 'M-1', item_id: 'T-AAAAA', body: 'x', progress: 'yes' }, 1)), /progress must be true or false/);
  assert.match(validateEvent(ev('codex', 'message.add', { id: 'M-1', item_id: 'T-AAAAA', body: 'x', commit: { sha: 'not a sha' } }, 1)), /commit must be/);
  assert.equal(validateEvent(ev('codex', 'message.add', { id: 'M-1', item_id: 'T-AAAAA', body: 'x', commit: { sha: 'abc1234', branch: 'main' } }, 1)), null);
  assert.match(validateEvent(ev('codex', 'agent.status', { state: 'working', commit: { sha: 'zz' } }, 1)), /commit/);
  const st = buildState([
    ev('me', 'item.create', { id: 'T-AAAAA', kind: 'task', title: 'x', to: ['codex'], project: P }, 1),
    ev('codex', 'message.add', { id: 'M-1', item_id: 'T-AAAAA', body: '@me half done', progress: true }, 2),
  ]);
  const item = st.items.get('T-AAAAA');
  assert.equal(messageIsFor(item.messages[0], item, 'me'), false, 'an @mention in a progress line wakes nobody');
});

// ------------------------------------------------------------------ resolve --commit

test('resolve --commit: checked in this checkout, recorded on the item as ready to merge', async () => {
  const home = path.join(tmp, 'h-commit');
  const repo = gitRepo(path.join(tmp, 'commit-repo'));
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo }).toString().trim();
  const t = (await ccJson(home, ['task', 'Add a port setting', '--to', 'codex', '--as', 'me'], repo)).item.id;
  const r = await ccJson(home, ['resolve', t, '-m', 'added it', '--commit', 'HEAD', '--as', 'codex'], repo);
  assert.equal(r.item.status, 'resolved');
  assert.equal(r.item.resolution, `added it (commit ${sha.slice(0, 9)} on main)`);
  assert.deepEqual(r.item.commit, { sha, branch: 'main', subject: 'Add the port setting', ts: null });
  const text = await cc(home, ['show', t, '--as', 'me'], repo);
  assert.match(text, new RegExp(`commit: +${sha.slice(0, 9)} on main · Add the port setting  ready to merge`));
  const t2 = (await ccJson(home, ['task', 'Another', '--to', 'codex', '--as', 'me'], repo)).item.id;
  assert.match(await ccFail(home, ['resolve', t2, '--commit', 'deadbeef', '--as', 'codex'], repo), /no commit "deadbeef"/);
  assert.match(await ccFail(home, ['resolve', t2, '--commit', '--upload-pack=x', '--as', 'codex'], repo), /is not a commit/);
  assert.equal((await ccJson(home, ['show', t2, '--as', 'me'], repo)).item.status, 'open', 'a bad --commit resolves nothing');
});

// ------------------------------------------------------------------ create: --after, --look, duplicates

test('create: --after queues behind another item; --look needs pictures', async () => {
  const home = path.join(tmp, 'h-create');
  const repo = gitRepo(path.join(tmp, 'create-repo'));
  const a = (await ccJson(home, ['task', 'Build the API', '--to', 'codex', '--as', 'claude'], repo)).item.id;
  const b = await ccJson(home, ['task', 'Build the UI on it', '--to', 'codex', '--after', a, '--as', 'claude'], repo);
  assert.deepEqual(b.item.depends_on, [a]);
  assert.equal(b.item.ready, false);
  assert.match(await ccFail(home, ['decision', 'Which header?', '--option', 'a', '--option', 'b', '--look', '--to', 'me', '--as', 'claude'], repo), /needs a picture of each option/);
  const png = path.join(tmp, 'a.png');
  fs.writeFileSync(png, Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8cfc0f01f0005000201e2b2a5d10000000049454e44ae426082', 'hex'));
  const look = await ccJson(home, ['decision', 'Which header?', '--option', 'a', '--option', 'b', '--look', '-f', png, '--to', 'me', '--as', 'claude'], repo);
  assert.ok(look.item.tags.includes('look'));
});

test('similarItems: same question in other words matches; a different one does not', () => {
  const st = buildState([
    ev('claude', 'item.create', { id: 'Q-AAAAA', kind: 'question', title: 'Which port should the dev server use?', to: ['me'], project: P }, 1),
    ev('claude', 'item.create', { id: 'Q-BBBBB', kind: 'question', title: 'Should the candy level have a timer?', to: ['me'], project: P }, 2),
    ev('claude', 'item.create', { id: 'T-CCCCC', kind: 'task', title: 'Dev server port setting', to: ['codex'], project: P }, 3),
    ev('claude', 'item.create', { id: 'Q-DDDDD', kind: 'question', title: 'Old: dev server ports?', to: ['me'], project: P }, 4),
    ev('me', 'item.update', { id: 'Q-DDDDD', set: { status: 'resolved' } }, 5),
  ]);
  const hit = similarItems(st, { project: P, title: 'What port for the dev server?' });
  assert.deepEqual(hit.map((h) => h.item.id), ['Q-AAAAA'], 'open questions only: not tasks, not resolved ones');
  assert.deepEqual(similarItems(st, { project: P, title: 'Should the valley level have a timer?' }).map((h) => h.item.id), []);
  assert.deepEqual(similarItems(st, { project: 'other/repo', title: 'Which port should the dev server use?' }), []);
});

test('create: an agent asking what an open item already asks is pointed at it; --new asks anyway', async () => {
  const home = path.join(tmp, 'h-dupe');
  const repo = gitRepo(path.join(tmp, 'dupe-repo'));
  const q = (await ccJson(home, ['question', 'Which port should the dev server use?', '--to', 'me', '--as', 'claude'], repo)).item.id;
  const err = await ccFail(home, ['question', 'What port for the dev server?', '--to', 'me', '--as', 'codex'], repo);
  assert.match(err, /not created: an open item asks much the same in acme\/pipe/);
  assert.match(err, new RegExp(`${q} question from claude: Which port should the dev server use\\?`));
  assert.match(err, new RegExp(`ccchat reply ${q} -m "\\.\\.\\." --as codex`));
  assert.ok((await ccJson(home, ['question', 'What port for the dev server?', '--to', 'me', '--new', '--as', 'codex'], repo)).item.id);
  // you can always ask; tasks are not guarded
  assert.ok((await ccJson(home, ['question', 'Which port does the dev server use?', '--to', 'claude', '--as', 'me'], repo)).item.id);
  assert.ok((await ccJson(home, ['task', 'Dev server port: which one', '--to', 'codex', '--as', 'claude'], repo)).item.id);
});

// ------------------------------------------------------------------ heartbeat, dispatched, board

test('heartbeat: a session without hooks counts as open and listening for its ttl', async () => {
  const home = path.join(tmp, 'h-beat');
  const repo = gitRepo(path.join(tmp, 'beat-repo'));
  const r = await ccJson(home, ['heartbeat', '--ttl', '120', '--as', 'copilot'], repo);
  assert.equal(r.ttl, 120);
  const prev = process.env.CCCHAT_HOME;
  process.env.CCCHAT_HOME = home;
  try {
    const open = openSession('copilot', 'acme/pipe');
    assert.equal(open?.why, 'listening (its heartbeat)');
    assert.equal(openSession('copilot', 'acme/pipe', { now: Date.now() + 121_000 }), null, 'gone after its ttl');
  } finally {
    if (prev == null) delete process.env.CCCHAT_HOME;
    else process.env.CCCHAT_HOME = prev;
  }
  const st = (await ccJson(home, ['agents', '--here', '--as', 'me'], repo)).agents.find((a) => a.actor === 'copilot');
  assert.deepEqual([st.state, st.via], ['listening', 'heartbeat']);
  assert.match(await ccFail(home, ['heartbeat', '--ttl', '5', '--as', 'copilot'], repo), /--ttl is in seconds/);
  assert.match(await ccFail(home, ['heartbeat', '--as', 'me'], repo), /for agent sessions/);
});

test('what a run ccchat watch started posts is marked; the board shows branch, last commit and what waits on you', async () => {
  const home = path.join(tmp, 'h-board');
  const repo = gitRepo(path.join(tmp, 'board-repo'));
  const t = (await ccJson(home, ['task', 'Port it', '--to', 'codex', '--as', 'me'], repo)).item.id;
  const r = await ccJson(home, ['reply', t, '-m', 'on it', '--as', 'codex'], repo, { CCCHAT_DISPATCHED: '1' });
  const shown = await ccJson(home, ['show', t, '--as', 'me'], repo);
  assert.equal(shown.messages.at(-1).dispatched, true);
  assert.ok(r);
  assert.match(await cc(home, ['show', t, '--as', 'me'], repo), /codex .* · in a run ccchat watch started/);

  await cc(home, ['start', t, '--as', 'codex'], repo);
  const q1 = (await ccJson(home, ['question', 'Small thing?', '--to', 'me', '--as', 'codex'], repo)).item.id;
  const q2 = (await ccJson(home, ['decision', 'Which database engine?', '--option', 'a', '--option', 'b', '--to', 'me', '--blocks', t, '--as', 'codex'], repo)).item.id;
  const board = await ccJson(home, ['agents', '--here', '--as', 'me'], repo);
  const codex = board.agents.find((a) => a.actor === 'codex');
  assert.equal(codex.branch, 'main');
  assert.equal(codex.commit?.subject, 'Add the port setting');
  assert.deepEqual(board.waiting_on_you.map((i) => i.id), [q2, q1], 'what unblocks the most first');
  const text = await cc(home, ['agents', '--here', '--as', 'me'], repo);
  assert.match(text, /on +main · [0-9a-f]{7} Add the port setting/);
  assert.match(text, /Waiting on you \(2\)/);
});

test('hook stop: free plan work is assigned to the agent it is handed to, so no other agent gets it too', async () => {
  const home = path.join(tmp, 'h-free');
  const repo = gitRepo(path.join(tmp, 'free-repo'));
  const file = path.join(tmp, 'free-plan.json');
  fs.writeFileSync(file, JSON.stringify({ title: 'Ship v2', items: [{ key: 'strings', title: 'Translate the strings' }] }));
  await cc(home, ['plan', 'apply', file, '--as', 'claude'], repo);
  const task = (await ccJson(home, ['list', '--kind', 'task', '--as', 'me'], repo)).items.find((i) => i.title === 'Translate the strings');
  assert.deepEqual(task.to, []);
  for (const a of ['codex', 'copilot']) await cc(home, ['inbox', '--as', a], repo);
  const r = await stopHook(home, 'codex', codexStop(repo, 'sf'));
  assert.equal(r.json.decision, 'block', r.err);
  assert.match(r.json.reason, new RegExp(`you have been given free work in acme/pipe: ${task.id} Translate the strings`));
  assert.ok(r.json.reason.includes(`hand it back with a reason (ccchat assign ${task.id} claude`), r.json.reason);
  const after = await ccJson(home, ['show', task.id, '--as', 'me'], repo);
  assert.deepEqual(after.item.to, ['codex']);
  assert.match(after.messages.at(-1).body, /codex took this/);
  // copilot, idle too, is not handed the same task
  const cp = await stopHook(home, 'copilot', { ...codexStop(repo, 'sc'), sessionId: 'sc', stopReason: 'end_turn' });
  assert.notEqual(cp.json.decision, 'block', cp.json.reason);
});
