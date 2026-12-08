import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildState, makeEvent, validateEvent, normalizeId, expandTo } from '../web/model.js';

const create = (actor, data, ts) => makeEvent(actor, 'item.create', { title: 't', kind: 'question', to: ['me'], ...data }, ts);

test('ball ping-pongs between asker and addressee', () => {
  const evs = [create('claude', { id: 'Q-AAAAA' }, 1)];
  let st = buildState(evs);
  assert.deepEqual(st.items.get('Q-AAAAA').waiting_on, ['me']);
  evs.push(makeEvent('me', 'message.add', { id: 'M-1', item_id: 'Q-AAAAA', body: 'which one?' }, 2));
  st = buildState(evs);
  assert.deepEqual(st.items.get('Q-AAAAA').waiting_on, ['claude']);
  evs.push(makeEvent('claude', 'message.add', { id: 'M-2', item_id: 'Q-AAAAA', body: 'the first' }, 3));
  assert.deepEqual(buildState(evs).items.get('Q-AAAAA').waiting_on, ['me']);
  evs.push(makeEvent('me', 'item.update', { id: 'Q-AAAAA', set: { status: 'resolved', resolution: 'ok' } }, 4));
  const it = buildState(evs).items.get('Q-AAAAA');
  assert.equal(it.closed, true);
  assert.deepEqual(it.waiting_on, []);
  assert.equal(it.resolved_by, 'me');
});

test('tasks wait on the assignee; notes never wait', () => {
  const st = buildState([
    create('me', { id: 'T-AAAAA', kind: 'task', to: ['codex'] }, 1),
    makeEvent('codex', 'message.add', { id: 'M-1', item_id: 'T-AAAAA', body: 'on it' }, 2),
    create('claude', { id: 'N-AAAAA', kind: 'note', to: ['all'] }, 3),
  ]);
  assert.deepEqual(st.items.get('T-AAAAA').waiting_on, ['codex']);
  assert.deepEqual(st.items.get('N-AAAAA').waiting_on, []);
});

test('dependencies: blocked_by, unblocks (transitive), depth', () => {
  const st = buildState([
    create('claude', { id: 'D-AAAAA', kind: 'decision' }, 1),
    create('me', { id: 'T-AAAAA', kind: 'task', to: ['codex'], depends_on: ['D-AAAAA'] }, 2),
    create('me', { id: 'T-BBBBB', kind: 'task', to: ['copilot'], depends_on: ['T-AAAAA'] }, 3),
  ]);
  assert.deepEqual(st.items.get('T-AAAAA').blocked_by, ['D-AAAAA']);
  assert.equal(st.items.get('T-BBBBB').is_blocked, true);
  assert.equal(st.items.get('D-AAAAA').unblocks, 2);
  assert.equal(st.items.get('T-BBBBB').depth, 2);
});

test('replay is order-independent, including updates that arrive before their item', () => {
  const evs = [
    create('claude', { id: 'Q-AAAAA' }, 10),
    makeEvent('me', 'message.add', { id: 'M-1', item_id: 'Q-AAAAA', body: 'x' }, 11),
    makeEvent('me', 'item.update', { id: 'Q-AAAAA', set: { status: 'resolved' } }, 12),
  ];
  const a = buildState(evs).items.get('Q-AAAAA');
  const b = buildState([...evs].reverse()).items.get('Q-AAAAA');
  assert.equal(a.status, 'resolved');
  assert.equal(b.status, 'resolved');
  // clock skew: the phone's update has an earlier timestamp than the create
  const skew = buildState([makeEvent('me', 'item.update', { id: 'Q-AAAAA', set: { priority: 'high' } }, 5), create('claude', { id: 'Q-AAAAA' }, 10)]);
  assert.equal(skew.items.get('Q-AAAAA').priority, 'high');
});

test('duplicate events are idempotent', () => {
  const e = create('claude', { id: 'Q-AAAAA' }, 1);
  const m = makeEvent('me', 'message.add', { id: 'M-1', item_id: 'Q-AAAAA', body: 'x' }, 2);
  assert.equal(buildState([e, e, m, m]).items.get('Q-AAAAA').messages.length, 1);
});

test('validation', () => {
  assert.equal(validateEvent(create('claude', { id: 'Q-AAAAA' }, 1)), null);
  assert.match(validateEvent(create('Claude Code', { id: 'Q-AAAAA' }, 1)), /actor/);
  assert.match(validateEvent(create('claude', { id: 'Q-AAAAA', kind: 'nope' }, 1)), /kind/);
  assert.match(validateEvent(makeEvent('me', 'item.update', { id: 'Q-AAAAA', set: { from: 'x' } })), /not updatable/);
  assert.match(validateEvent(makeEvent('me', 'edge.add', { from: 'A', to: 'A' })), /itself/);
});

test('helpers', () => {
  assert.equal(normalizeId('d-7kq2m'), 'D-7KQ2M');
  assert.equal(normalizeId('D7KQ2M'), 'D-7KQ2M');
  assert.deepEqual(expandTo(['agents'], 'claude').sort(), ['codex', 'copilot']);
  assert.deepEqual(expandTo(['all'], 'me').sort(), ['claude', 'codex', 'copilot']);
});
