// Pings: "hey codex, what's the latest?" A question tagged "ping" that reaches the agent like any
// question for it, gets a "seen" receipt when it is shown to the agent, and stops waiting on
// anyone once the agent answers.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { buildState, makeEvent, newMessageId, pingEvents, pingInfo, pingProject, pingHint, pingsFor, validateEvent } from '../web/model.js';
import { needsAgent, wakePrompt } from '../cli/watch.js';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'ccchat.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ccchat-ping-'));
const run = promisify(execFile);
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDECODE|AI_AGENT|CCCHAT_|CODEX_|COPILOT_)/.test(k)));
const ev = (actor, type, data, ts) => makeEvent(actor, type, data, ts);
const msg = (actor, item_id, body, ts, extra = {}) => ev(actor, 'message.add', { id: newMessageId(), item_id, body, ...extra }, ts);

after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

// ------------------------------------------------------------------ model

test('a ping is a question to one agent; pinging again adds to the open one; an answer waits on nobody', () => {
  let events = [ev('codex', 'agent.status', { state: 'working', project: 'acme/app' }, 1)];
  const first = pingEvents(buildState(events), { from: 'me', agent: 'codex', project: 'acme/app', message: 'What happened with the migration?\nIt looked stuck.', now: 100 });
  assert.equal(first.again, false);
  events = [...events, ...first.events];
  let st = buildState(events);
  let q = st.items.get(first.id);
  assert.deepEqual([q.kind, q.to, q.tags, q.is_ping, q.project], ['question', ['codex'], ['ping'], true, 'acme/app']);
  assert.equal(q.title, 'Ping: What happened with the migration?');
  assert.deepEqual(q.waiting_on, ['codex']);
  assert.ok(needsAgent({ item: q }, 'codex'), 'watch starts an idle agent for a ping');
  assert.deepEqual(pingInfo(q), { agent: 'codex', from: 'me', askedAt: 100, ask: 'What happened with the migration?\nIt looked stuck.', seenAt: null, answeredAt: null, answer: '', closed: false });

  // shown to codex: a quiet system receipt (not news, never a buzz)
  const receipt = msg('codex', q.id, '👀 codex has seen this (ccchat inbox)', 150, { system: true, seen: true, quiet: true });
  assert.equal(validateEvent(receipt), null);
  assert.match(validateEvent({ ...receipt, data: { ...receipt.data, seen: 'yes' } }), /seen must be/);
  events.push(receipt);
  st = buildState(events);
  assert.equal(pingInfo(st.items.get(q.id)).seenAt, 150);
  assert.deepEqual(st.items.get(q.id).waiting_on, ['codex'], 'seeing it is not answering it');

  // codex answers with a reply: for your information, nobody's turn
  events.push(msg('codex', q.id, 'Migrating the users table; waiting on DB creds.', 200));
  st = buildState(events);
  q = st.items.get(q.id);
  assert.deepEqual(q.waiting_on, []);
  assert.equal(pingInfo(q).answeredAt, 200);
  assert.equal(pingInfo(q).answer, 'Migrating the users table; waiting on DB creds.');

  // ...unless it asks you something with @me
  st = buildState([...events, msg('codex', q.id, '@me can you send the creds?', 210)]);
  assert.deepEqual(st.items.get(q.id).waiting_on, ['me']);

  // ping again: the same item, a new ask, not seen yet
  const again = pingEvents(st, { from: 'me', agent: 'codex', project: 'acme/app', now: 300 });
  assert.deepEqual([again.again, again.id], [true, q.id]);
  events = [...events, ...again.events];
  st = buildState(events);
  q = st.items.get(q.id);
  assert.deepEqual(q.waiting_on, ['codex']);
  assert.deepEqual([pingInfo(q).askedAt, pingInfo(q).ask, pingInfo(q).seenAt, pingInfo(q).answeredAt], [300, "Ping again: what's the latest?", null, null]);

  // resolving it answers it; the next ping is a new item
  events.push(ev('codex', 'item.update', { id: q.id, set: { status: 'resolved', resolution: 'All done, PR is up.' } }, 400));
  st = buildState(events);
  assert.deepEqual([pingInfo(st.items.get(q.id)).answeredAt, pingInfo(st.items.get(q.id)).answer], [400, 'All done, PR is up.']);
  assert.equal(pingsFor(st, 'codex').length, 0);
  assert.equal(pingsFor(st, 'codex', { all: true }).length, 1);
  const third = pingEvents(st, { from: 'me', agent: 'codex', project: 'acme/app', now: 500 });
  assert.equal(third.again, false);
  assert.notEqual(third.id, q.id);
  assert.equal(st.items.get(q.id).title, 'Ping: What happened with the migration?');
  assert.equal(buildState([...events, ...third.events]).items.get(third.id).title, "Ping: what's the latest?");
});

test('pings go where the agent is, and say what will happen to them', () => {
  const now = 10_000_000;
  const work = [
    ev('me', 'item.create', { id: 'T-AAAAA', kind: 'task', title: 'x', project: 'acme/old', to: ['codex'] }, now - 50_000),
    msg('codex', 'T-AAAAA', 'on it', now - 40_000),
  ];
  // no status anywhere: where it last said something
  assert.equal(pingProject(buildState(work), 'codex', { fallback: 'acme/here', now }), 'acme/old');
  assert.equal(pingProject(buildState([]), 'codex', { fallback: 'acme/here', now }), 'acme/here');
  // a session listening in another repo wins; so does an explicit choice
  const listening = [...work, ev('codex', 'agent.status', { state: 'listening', project: 'acme/new', until: now + 60_000 }, now - 90_000)];
  assert.equal(pingProject(buildState(listening), 'codex', { now }), 'acme/new');
  assert.equal(pingProject(buildState(listening), 'codex', { preferred: 'acme/x', now }), 'acme/x');
  // a "working" line from hours ago is no live session: the latest sign of life decides
  const old = [...work, ev('codex', 'agent.status', { state: 'working', project: 'acme/new' }, now - 5 * 3600_000)];
  assert.equal(pingProject(buildState(old), 'codex', { now }), 'acme/old');

  assert.match(pingHint(buildState(listening), 'codex', 'acme/new', now), /listening: it should see this within seconds/);
  assert.match(pingHint(buildState(old), 'codex', 'acme/new', now), /on a turn \(5h\).*prompt in its terminal/);
  const idle = buildState([ev('codex', 'agent.status', { state: 'idle', project: 'acme/new' }, now - 1000)]);
  assert.match(pingHint(idle, 'codex', 'acme/new', now), /idle and nothing is listening: ccchat watch starts it/);
  assert.match(pingHint(idle, 'codex', 'acme/other', now), /No codex session has reported from acme\/other/);
  assert.match(pingHint(buildState([]), 'copilot', 'acme/new', now), /hasn't used ccchat yet/);

  // the run watch starts is told it is a check-in; ids only, never message text
  const p = wakePrompt('codex', 'acme/app', ['Q-AAAAA', 'T-BBBBB'], ['Q-AAAAA"; rm -rf /']);
  assert.match(p, /Q-AAAAARM-RF is a check-in \(a ping\): answer it first/);
  assert.ok(!p.includes('rm -rf') && !p.includes('"'));
});

// ------------------------------------------------------------------ CLI

const env = (home) => ({ ...baseEnv, CCCHAT_HOME: home, NO_COLOR: '1' });
const cc = async (home, args, cwd) => (await run(process.execPath, [BIN, ...args], { env: env(home), cwd })).stdout;
const ccJson = async (home, args, cwd) => JSON.parse(await cc(home, [...args, '--json'], cwd));

test('CLI: ping, the agent\'s inbox, the receipt, the answer; watch says why it held off', async () => {
  const home = path.join(tmp, 'cli');
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:acme/p.git'], { cwd: repo });

  await cc(home, ['inbox', '--as', 'codex'], repo); // codex works in this checkout
  await cc(home, ['status', 'Migrating the users table', '--as', 'codex'], repo);
  await assert.rejects(run(process.execPath, [BIN, 'ping', 'codex', '--as', 'codex'], { env: env(home), cwd: repo }), (e) => /can't ping yourself/.test(e.stderr));
  await assert.rejects(run(process.execPath, [BIN, 'ping', 'nobody', '--as', 'me'], { env: env(home), cwd: repo }), (e) => /nobody called "nobody"/.test(e.stderr));

  const text = await cc(home, ['ping', 'codex', 'what happened with the migration?', '--as', 'me'], tmp);
  const id = text.match(/pinged codex in acme\/p: (Q-\w{5})/)?.[1];
  assert.ok(id, text);
  assert.match(text, /codex is on a turn .*: it sees this when the turn ends/);
  assert.match(text, new RegExp(`ccchat wait ${id}`));

  // watch: codex used ccchat here a moment ago, so it doesn't start a second run, and says so on the ping, once
  const w = await ccJson(home, ['watch', '--agents', 'codex', '--once', '--backlog'], tmp);
  assert.equal(w.decisions[0].action, 'skip');
  const notes = async () => (await ccJson(home, ['show', id], repo)).messages.filter((m) => m.system);
  assert.equal((await notes()).length, 1);
  assert.match((await notes())[0].body, /ccchat watch didn't start codex: codex used ccchat in .* min ago\. codex gets this when that turn ends/);
  await ccJson(home, ['watch', '--agents', 'codex', '--once', '--backlog'], tmp);
  assert.equal((await notes()).length, 1);

  // codex's inbox opens with the ping and how to answer it; showing it posts a receipt, once
  const inbox = await cc(home, ['inbox', '--as', 'codex'], repo);
  assert.match(inbox, new RegExp(`Pinged \\(1\\)[^\\n]*\\n\\s+${id} the human pinged you \\d+s ago:\\n\\s+what happened with the migration\\?`));
  assert.match(inbox, new RegExp(`ccchat answer ${id} -m "\\.\\.\\." --as codex`));
  assert.match(inbox, /ask it as its own item/);
  assert.match(inbox, /Waiting on you \(0\)/, 'the ping is not listed twice');
  let shown = await ccJson(home, ['show', id], repo);
  const receipts = shown.messages.filter((m) => m.body.includes('has seen this'));
  assert.equal(receipts.length, 1);
  assert.deepEqual([receipts[0].author, receipts[0].system, receipts[0].body], ['codex', true, '👀 codex has seen this (ccchat inbox)']);
  await cc(home, ['inbox', '--as', 'codex'], repo);
  assert.equal((await ccJson(home, ['show', id], repo)).messages.filter((m) => m.body.includes('has seen this')).length, 1);
  // the receipt is no news for the human
  assert.doesNotMatch(await cc(home, ['inbox', '--peek', '--as', 'me'], repo), /has seen this/);

  // pinging again: same item, a new ask, seen again
  const again = await ccJson(home, ['ping', 'codex', '-m', 'still there?', '--as', 'me'], repo);
  assert.deepEqual([again.pings[0].id, again.pings[0].again], [id, true]);
  assert.match(await cc(home, ['inbox', '--as', 'codex'], repo), /the human pinged you \d+s ago:\n\s+still there\?/);
  assert.equal((await ccJson(home, ['show', id], repo)).messages.filter((m) => m.body.includes('has seen this')).length, 2);

  // the answer: a reply leaves it with nobody; it is off codex's list and not on yours
  await cc(home, ['reply', id, '-m', 'Halfway; waiting on DB creds (asked in D-xxxxx)', '--as', 'codex'], repo);
  shown = await ccJson(home, ['show', id], repo);
  assert.deepEqual(shown.item.waiting_on, []);
  assert.doesNotMatch(await cc(home, ['inbox', '--as', 'codex'], repo), /Pinged/);
  assert.equal((await ccJson(home, ['inbox', '--peek', '--as', 'me'], repo)).waiting_on_you.length, 0);

  // `ping all`: every agent that has shown up but you
  const all = await ccJson(home, ['ping', 'all', '--as', 'claude'], repo);
  assert.deepEqual(all.pings.map((p) => p.agent), ['codex']);

  // PowerShell hands node an unquoted codex,claude as one argument: "codex claude"
  const two = await ccJson(home, ['ping', 'codex claude', '--as', 'me'], repo);
  assert.deepEqual(two.pings.map((p) => p.agent), ['codex', 'claude']);
});
