import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildState, makeEvent, validateEvent, normalizeId, expandTo, parseMentions, messageIsFor, mediaKind, mediaByRef, MEDIA_REF_RE } from '../web/model.js';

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

// ---------------------------------------------------------------- @mentions

test('mentions: only known actors and groups count', () => {
  assert.deepEqual(parseMentions('@codex can you check? cc @Claude.'), ['codex', 'claude']);
  assert.deepEqual(parseMentions('mail me@example.com, ping @stranger, see a/@codex'), []);
  assert.deepEqual(parseMentions('@agents then @all then @codex @codex'), ['agents', 'all', 'codex']);
  assert.deepEqual(parseMentions('@devin hi', ['me', 'claude', 'devin']), ['devin']);
});

test('mentions: a reply to one agent waits on that agent only, and its answer comes back', () => {
  const evs = [create('claude', { id: 'Q-BBBBB' }, 1)]; // claude asks me
  evs.push(makeEvent('me', 'message.add', { id: 'M-1', item_id: 'Q-BBBBB', body: '@codex can you check the spacing?' }, 2));
  const st = buildState(evs);
  assert.deepEqual(st.items.get('Q-BBBBB').waiting_on, ['codex']);
  const m = st.messages.get('M-1');
  assert.deepEqual(m.mentions, ['codex']);
  assert.equal(messageIsFor(m, 'codex', st.actors), true);
  assert.equal(messageIsFor(m, 'claude', st.actors), false);
  // codex answers without mentioning anyone: the ball goes back to me, who asked
  evs.push(makeEvent('codex', 'message.add', { id: 'M-2', item_id: 'Q-BBBBB', body: 'looks fine' }, 3));
  assert.deepEqual(buildState(evs).items.get('Q-BBBBB').waiting_on, ['me']);
});

test('mentions: agents mention each other', () => {
  // claude asked me, then pulls codex in; codex's answer goes to claude, not to me
  const evs = [create('claude', { id: 'Q-CCCCC' }, 1)];
  evs.push(makeEvent('claude', 'message.add', { id: 'M-1', item_id: 'Q-CCCCC', body: '@codex does the API already do this?' }, 2));
  assert.deepEqual(buildState(evs).items.get('Q-CCCCC').waiting_on, ['codex']);
  evs.push(makeEvent('codex', 'message.add', { id: 'M-2', item_id: 'Q-CCCCC', body: 'yes, since v2' }, 3));
  let it = buildState(evs).items.get('Q-CCCCC');
  assert.deepEqual(it.waiting_on, ['claude']);
  assert.equal(it.reply_to, 'claude');
  // claude goes on without a mention: back to the normal ping-pong with me
  evs.push(makeEvent('claude', 'message.add', { id: 'M-3', item_id: 'Q-CCCCC', body: 'great, ok to ship?' }, 4));
  it = buildState(evs).items.get('Q-CCCCC');
  assert.deepEqual(it.waiting_on, ['me']);
  assert.equal(it.reply_to, null);

  // a task stays with its assignee and adds whoever is mentioned, then whoever is answered
  const t = [create('me', { id: 'T-DDDDD', kind: 'task', to: ['codex'] }, 1)];
  t.push(makeEvent('codex', 'message.add', { id: 'M-4', item_id: 'T-DDDDD', body: '@claude which schema?' }, 2));
  assert.deepEqual(buildState(t).items.get('T-DDDDD').waiting_on, ['codex', 'claude']);
  t.push(makeEvent('claude', 'message.add', { id: 'M-5', item_id: 'T-DDDDD', body: 'v3' }, 3));
  assert.deepEqual(buildState(t).items.get('T-DDDDD').waiting_on, ['codex']);
});

test('system lines ("woke codex") never move the ball or count as news', () => {
  const evs = [
    create('claude', { id: 'Q-EEEEE' }, 1),
    makeEvent('me', 'message.add', { id: 'M-1', item_id: 'Q-EEEEE', body: '@codex look' }, 2),
    makeEvent('codex', 'message.add', { id: 'M-2', item_id: 'Q-EEEEE', body: '⏰ woke codex', system: true }, 3),
  ];
  const st = buildState(evs);
  const it = st.items.get('Q-EEEEE');
  assert.deepEqual(it.waiting_on, ['codex']);
  assert.equal(it.last_speaker, 'me');
  assert.deepEqual(st.messages.get('M-2').mentions, []);
  assert.equal(messageIsFor(st.messages.get('M-2'), 'me', st.actors), false);
  assert.match(validateEvent(makeEvent('codex', 'message.add', { id: 'M-3', item_id: 'Q-EEEEE', body: 'x', system: 'yes' })), /system/);
});

test('media are numbered per kind in the order attached, the same on every machine', () => {
  const att = (id, mime, ts, label) => makeEvent('claude', 'attachment.add', { id, item_id: 'Q-AAAAA', name: `${id}.bin`, mime, size: 10, label }, ts);
  const evs = [
    create('claude', { id: 'Q-AAAAA' }, 1),
    att('A-C', 'image/png', 4, 'Before: dashed line'),
    att('A-A', 'video/mp4', 3),
    att('A-B', 'image/webp', 2, '  '),
    att('A-D', 'text/markdown', 5),
    att('A-E', 'audio/x-m4a', 6, 'Click on load'),
    att('A-F', 'image/svg+xml', 7),
  ];
  // whatever order the events arrive in
  for (const order of [evs, [...evs].reverse()]) {
    const it = buildState(order).items.get('Q-AAAAA');
    const by = Object.fromEntries(it.attachments.map((a) => [a.id, a.ref || null]));
    assert.deepEqual(by, { 'A-B': 'Image 1', 'A-A': 'Video 1', 'A-C': 'Image 2', 'A-D': null, 'A-E': 'Audio 1', 'A-F': null });
    assert.equal(it.attachments.find((a) => a.id === 'A-C').label, 'Before: dashed line');
    assert.equal(it.attachments.find((a) => a.id === 'A-B').label, null); // blank is no label
    assert.equal(mediaByRef(it, 'Fig', '2').id, 'A-C');
    assert.equal(mediaByRef(it, 'screenshot', 1).id, 'A-B');
    assert.equal(mediaByRef(it, 'clip', 1).id, 'A-A');
    assert.equal(mediaByRef(it, 'recording', 1).id, 'A-E');
    assert.equal(mediaByRef(it, 'image', 3), null);
  }
  assert.deepEqual([...'Image 2 vs fig. 1, screenshot #2 and Video 1; not image2x'.matchAll(MEDIA_REF_RE)].map((m) => m[0]), ['Image 2', 'fig. 1', 'screenshot #2', 'Video 1']);
  assert.equal(mediaKind('image/svg+xml'), null); // never inline: SVG can carry script
  assert.match(validateEvent(att('A-G', 'image/png', 8, 'x'.repeat(201))), /label too long/);
  assert.equal(validateEvent(att('A-G', 'image/png', 8, 'Header at 375px')), null);
});
