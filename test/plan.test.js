// Plans: an orchestrating agent lays out a goal, its items and their order (`ccchat plan apply`),
// hears when items finish, and sees what is ready to hand out and who is free.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { buildState, makeEvent, planStatus, plansOf, agentStatus } from '../web/model.js';
import { planEvents, findCycle, PlanError } from '../cli/plan.js';
import { Store } from '../cli/store.js';
import { relevantEvents } from '../cli/activity.js';
import { needsAgent } from '../cli/watch.js';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'ccchat.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ccchat-plan-'));
const run = promisify(execFile);
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDECODE|AI_AGENT|CCCHAT_|CODEX_|COPILOT_)/.test(k)));
const ev = (actor, type, data, ts) => makeEvent(actor, type, data, ts);

after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const SPEC = {
  title: 'Ship the job queue',
  body: 'A durable queue.',
  items: [
    { key: 'store', kind: 'decision', title: 'SQLite or Postgres?', options: ['SQLite', 'Postgres'] },
    { key: 'schema', title: 'Write the schema', to: 'codex', after: ['store'] },
    { key: 'worker', title: 'Queue worker', after: ['schema'] },
    { key: 'lint', title: 'Fix lint' },
    { key: 'docs', title: 'Document it', to: ['copilot'], after: ['worker'] },
  ],
};
const OPTS = { actor: 'claude', project: 'acme/q', now: 1000 };
const seen = [ev('codex', 'agent.status', { state: 'idle', project: 'acme/q' }, 1), ev('copilot', 'agent.status', { state: 'idle', project: 'acme/q' }, 2)];

/** Apply a spec to a list of events; returns the new events, the state after, and planEvents' result. */
function apply(events, spec, opts = {}) {
  const r = planEvents(buildState(events), spec, { ...OPTS, ...opts });
  const all = [...events, ...r.events];
  return { r, all, st: buildState(all) };
}
const byKey = (st, root, key) => [...st.items.values()].find((i) => i.plan === root && i.plan_key === key);

// ------------------------------------------------------------------ model + apply

test('plan apply lays out the goal, its items and their order; the goal waits for the last steps', () => {
  const { r, st } = apply(seen, SPEC);
  assert.equal(r.created, true);
  const root = st.items.get(r.rootId);
  assert.equal(root.is_plan, true);
  assert.deepEqual([root.kind, root.from, root.to, root.project], ['task', 'claude', ['claude'], 'acme/q']);
  const [store, schema, worker, lint, docs] = ['store', 'schema', 'worker', 'lint', 'docs'].map((k) => byKey(st, r.rootId, k));
  for (const i of [store, schema, worker, lint, docs]) assert.deepEqual([i.plan, i.plan_owner, i.project], [r.rootId, 'claude', 'acme/q']);
  assert.deepEqual(store.to, ['me']); // questions and decisions default to the human
  assert.deepEqual(worker.to, []); // tasks default to the plan's owner, to hand out
  assert.deepEqual(schema.depends_on, [store.id]);
  assert.deepEqual(docs.depends_on, [worker.id]);
  // only the sinks: what nothing else in the plan waits for
  assert.deepEqual([...root.depends_on].sort(), [lint.id, docs.id].sort());
  assert.deepEqual([lint.ready, schema.ready, store.ready, root.ready], [true, false, false, false]);

  const p = planStatus(st, r.rootId);
  assert.deepEqual([p.lead, p.total, p.done], ['claude', 5, 0]);
  assert.deepEqual(p.handOut.map((i) => i.id), [lint.id]);
  assert.deepEqual(p.needsYou.map((i) => i.id), [store.id]);
  assert.deepEqual(p.blocked.map((i) => i.id).sort(), [schema.id, worker.id, docs.id].sort());
  // codex and copilot only have blocked work: free to take something else
  assert.deepEqual(p.free, ['codex', 'copilot']);
  assert.deepEqual(plansOf(st, { owner: 'claude' }).map((i) => i.id), [r.rootId]);
  assert.deepEqual(agentStatus(st, 'claude', { now: 2000 }).leads.map((i) => i.id), [r.rootId]);
});

test('plan apply is idempotent, finds the plan again by title, and only writes what changed', () => {
  const first = apply(seen, SPEC);
  const again = apply(first.all, SPEC);
  assert.equal(again.r.created, false);
  assert.equal(again.r.rootId, first.r.rootId);
  assert.deepEqual(again.r.events, []);

  // the decision came back: Postgres. The plan moves: a migration step, lint dropped, docs re-ordered.
  const root = first.r.rootId;
  const d = byKey(first.st, root, 'store');
  const decided = [...first.all, ev('me', 'item.update', { id: d.id, set: { status: 'resolved', chosen_option: 'Postgres', resolution: 'Postgres' } }, 1500)];
  const next = apply(decided, {
    id: root,
    title: 'Ship the job queue on Postgres',
    items: [
      { key: 'migrate', title: 'Postgres migration', to: 'codex', after: ['store'] },
      { key: 'schema', after: ['store', 'migrate'] },
      { key: 'lint', cancel: true },
      { key: 'docs', after: ['schema'] },
    ],
  }, { now: 2000 });
  const st = next.st;
  const [migrate, schema, worker, lint, docs] = ['migrate', 'schema', 'worker', 'lint', 'docs'].map((k) => byKey(st, root, k));
  assert.equal(st.items.get(root).title, 'Ship the job queue on Postgres');
  assert.deepEqual([...schema.depends_on].sort(), [d.id, migrate.id].sort());
  assert.deepEqual(docs.depends_on, [schema.id]); // "after" is the whole list: worker was unlinked
  assert.equal(lint.status, 'cancelled');
  // worker and docs are both last steps now; the cancelled lint is not
  assert.deepEqual([...st.items.get(root).depends_on].sort(), [worker.id, docs.id].sort());
  assert.deepEqual(next.r.summary.untouched, [worker.id]);
  assert.deepEqual([next.r.summary.created.length, next.r.summary.cancelled.length], [1, 1]);
  assert.equal(migrate.ready, true); // the decision is in: ready, and handed to codex, so queued
  const p = planStatus(st, root);
  assert.deepEqual(p.queued.map((i) => i.id), [migrate.id]);
  assert.deepEqual(p.free, ['copilot']);
  assert.deepEqual(apply(next.all, { id: root, items: [{ key: 'docs', after: ['schema'] }] }).r.events, []);
});

test('plan apply refuses a broken file and writes nothing', () => {
  const { all, r } = apply(seen, SPEC);
  const bad = (spec, re, opts) => assert.throws(() => planEvents(buildState(all), spec, { ...OPTS, ...opts }), (e) => e instanceof PlanError && re.test(e.message));
  bad({ id: r.rootId, items: [{ key: 'schema', after: ['docs'] }] }, /dependency loop/);
  bad({ id: r.rootId, items: [{ key: 'x', title: 'X', after: ['nope'] }] }, /"nope" is neither a key in this plan nor an existing item id/);
  bad({ id: r.rootId, items: [{ key: 'a', title: 'A' }, { key: 'a', title: 'B' }] }, /used twice/);
  bad({ id: r.rootId, items: [{ key: 'store', kind: 'task' }] }, /can't change/);
  bad({ id: r.rootId, items: [{ key: 'new-thing' }] }, /needs a "title"/);
  bad({ id: r.rootId, items: [{ title: 'no key' }] }, /give it a "key"/);
  bad({ id: r.rootId, items: [{ key: 'z', title: 'Z', after: [r.rootId] }] }, /wait for the plan itself/);
  bad({ items: [] }, /needs a "title"/);
  bad({ id: byKey(buildState(all), r.rootId, 'lint').id, items: [] }, /is not a plan/);
  bad({ title: 'x', items: [{ key: 'a', title: 'A', to: 'Bad Name' }] }, /not a name/);
  assert.deepEqual(findCycle(new Map([['a', new Set(['b'])], ['b', new Set(['c'])], ['c', new Set(['a'])]])), ['a', 'b', 'c', 'a']);
  assert.equal(findCycle(new Map([['a', new Set(['b'])], ['b', new Set()]])), null);
});

// ------------------------------------------------------------------ who hears what

test('the plan owner hears when items are added, finished or reopened (not started), once', async () => {
  const store = await Store.open(path.join(tmp, 'store'));
  try {
    const { r, all, st } = apply(seen, SPEC);
    store.insertEvents(all);
    const lint = byKey(st, r.rootId, 'lint');
    const docs = byKey(st, r.rootId, 'docs');
    const mark = store.maxRowid();
    // copilot adds an item to claude's plan, codex starts and finishes lint (handed to it), copilot starts docs
    store.insertEvents([
      ev('copilot', 'item.create', { id: 'T-NEWNE', kind: 'task', title: 'Load test', to: ['copilot'], project: 'acme/q', tags: [`plan:${r.rootId}`] }, 3000),
      ev('claude', 'item.update', { id: lint.id, set: { to: ['codex'] } }, 3001),
      ev('codex', 'item.update', { id: lint.id, set: { status: 'in_progress' } }, 3002),
      ev('copilot', 'item.update', { id: docs.id, set: { status: 'in_progress' } }, 3003),
      ev('codex', 'item.update', { id: lint.id, set: { status: 'resolved', resolution: 'done' } }, 3004),
    ]);
    store._state = null;
    const got = relevantEvents(store, store.state(), 'claude', mark);
    const seenBy = Object.fromEntries(got.map(({ item, events }) => [item.id, events.map((e) => e.data.set?.status || e.type)]));
    assert.deepEqual(seenBy['T-NEWNE'], ['item.create']);
    assert.deepEqual(seenBy[lint.id], ['resolved']); // a start is nobody's news, and claude's own hand-off isn't either
    assert.equal(seenBy[docs.id], undefined); // copilot starting docs: no news
    assert.equal(seenBy[r.rootId], undefined); // not again through the goal, which waits on lint
    const st2 = store.state();
    assert.equal(needsAgent({ item: st2.items.get(lint.id) }, 'claude'), true); // watch would wake the owner
    assert.equal(needsAgent({ item: st2.items.get(lint.id) }, 'codex'), false);
  } finally {
    store.close();
  }
});

// ------------------------------------------------------------------ CLI

const env = (home) => ({ ...baseEnv, CCCHAT_HOME: home, NO_COLOR: '1' });
const cc = async (home, args, cwd) => (await run(process.execPath, [BIN, ...args], { env: env(home), cwd })).stdout;
const ccJson = async (home, args, cwd) => JSON.parse(await cc(home, [...args, '--json'], cwd));

test('CLI: plan apply / show, hand out, finish, and the owner\'s inbox', async () => {
  const home = path.join(tmp, 'cli');
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:acme/q.git'], { cwd: repo });
  const file = path.join(repo, 'plan.json');
  fs.writeFileSync(file, JSON.stringify(SPEC));

  const dry = await ccJson(home, ['plan', 'apply', file, '--dry-run', '--as', 'claude'], repo);
  assert.equal(dry.dry_run, true);
  assert.deepEqual((await ccJson(home, ['plan', 'list', '--as', 'claude'], repo)).plans, []);

  const text = await cc(home, ['plan', 'apply', file, '--as', 'claude'], repo);
  assert.match(text, /created plan (T-\w{5}): 5 items, 5 new links/);
  const root = text.match(/created plan (T-\w{5})/)[1];
  assert.match(text, /Ready to hand out \(1\)\n\s+T-\w{5} Fix lint/);
  assert.match(text, /Waiting on the human \(1\)\n\s+D-\w{5} SQLite or Postgres\?\s+unblocks 3/);
  assert.match(await cc(home, ['plan', 'apply', file, '--as', 'claude'], repo), /is already up to date/);
  fs.writeFileSync(path.join(repo, 'bad.json'), JSON.stringify({ id: root, items: [{ key: 'schema', after: ['docs'] }] }));
  await assert.rejects(run(process.execPath, [BIN, 'plan', 'apply', 'bad.json', '--as', 'claude'], { env: env(home), cwd: repo }), (e) => /plan not applied: .*dependency loop/.test(e.stderr));

  const shown = await ccJson(home, ['plan', 'show', root, '--as', 'me'], repo);
  const lint = shown.hand_out[0].id;
  const decision = shown.needs_you[0].id;
  // add one item by hand: the goal waits for it too
  const extra = (await ccJson(home, ['task', 'Load test it', '--plan', root, '--as', 'copilot'], repo)).item;
  assert.deepEqual([extra.plan, extra.to], [root, ['claude']]);
  assert.ok((await ccJson(home, ['show', root], repo)).item.depends_on.includes(extra.id));

  await cc(home, ['inbox', '--as', 'claude'], repo); // read everything so far
  await cc(home, ['status', 'around', '--as', 'codex'], repo);
  assert.match(await cc(home, ['assign', lint, 'codex', '-m', 'Quick one', '--as', 'claude'], repo), new RegExp(`${lint} handed to codex`));
  await cc(home, ['start', lint, '--as', 'codex'], repo);
  const done = await cc(home, ['resolve', lint, '-m', 'Fixed in abc123', '--as', 'codex'], repo);
  assert.match(done, /claude will see that it's done/);
  // codex's other task waits on the decision: nothing it can start, and it knows who hands out more
  assert.match(done, /Still yours in acme\/q:\n\s+T-\w{5} Write the schema \(blocked by D-\w{5}\)/);
  assert.match(done, /None of it can start yet\. claude runs this plan and hands out the next piece\./);
  const codex = (await ccJson(home, ['agents', '--as', 'me'], repo)).agents.find((a) => a.actor === 'codex');
  assert.match(codex.text, new RegExp(`^Finished ${lint}: Fix lint`));
  assert.equal(codex.focus, null);

  await cc(home, ['resolve', decision, '--option', '1', '--as', 'me'], repo);
  const inbox = await ccJson(home, ['inbox', '--as', 'claude'], repo);
  const news = Object.fromEntries(inbox.new_activity.map((a) => [a.item.id, a.events.map((e) => e.data.set?.status || e.type)]));
  assert.deepEqual(news[lint], ['resolved']);
  assert.ok(news[decision]);
  assert.equal(inbox.plans.length, 1);
  const p = inbox.plans[0];
  assert.deepEqual([p.id, p.done, p.total], [root, 2, 6]);
  assert.deepEqual(p.queued.map((i) => i.title), ['Write the schema']); // the decision unblocked codex's task
  assert.deepEqual(p.free, ['copilot']);
  // the plan section already lists the goal and the unassigned items: not repeated as waiting on claude
  assert.ok(!inbox.waiting_on_you.some((i) => i.id === root || (i.plan === root && !i.to.length)));
});
