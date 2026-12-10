import { test } from 'node:test';
import assert from 'node:assert/strict';
import { layoutFlow, edgeLabel, statusOf, CARD_W, CARD_H, GAP_X } from '../web/graph.js';

const node = (id, extra = {}) => ({ id, created: Number(id.replace(/\D/g, '')) || 0, ...extra });
const link = (source, target) => ({ source, target });

// A plan: decide, then build in steps, with a question one step needs and the goal at the end.
const plan = () => ({
  nodes: [node('D-1'), node('T-2'), node('T-3'), node('T-4'), node('Q-5'), node('T-6', { goal: true })],
  edges: [link('D-1', 'T-2'), link('T-2', 'T-3'), link('T-3', 'T-4'), link('Q-5', 'T-4'), link('T-2', 'T-4'), link('T-4', 'T-6')],
});

test('every arrow points down, and cards in a row never overlap', () => {
  const { nodes, edges } = plan();
  const L = layoutFlow(nodes, edges);
  for (const e of edges) assert.ok(L.cards.get(e.target).y > L.cards.get(e.source).y, `${e.source} above ${e.target}`);
  const rows = new Map();
  for (const c of L.cards.values()) rows.set(c.y, [...(rows.get(c.y) || []), c.x].sort((a, b) => a - b));
  for (const xs of rows.values()) for (let i = 1; i < xs.length; i++) assert.ok(xs[i] - xs[i - 1] >= CARD_W + GAP_X - 0.01);
  assert.deepEqual([...L.cards.keys()].sort(), nodes.map((n) => n.id).sort());
});

test('an arrow that skips a row runs in its own lane, clear of the cards', () => {
  const { nodes, edges } = plan();
  const L = layoutFlow(nodes, edges);
  const long = L.edges.find((e) => e.source === 'T-2' && e.target === 'T-4');
  const lane = long.stops.find((s) => s.y2 != null);
  assert.ok(lane, 'T-2 → T-4 passes the row of T-3');
  for (const c of L.cards.values()) {
    if (c.y !== lane.y) continue;
    assert.ok(lane.x < c.x || lane.x > c.x + CARD_W, 'the lane does not cross a card');
  }
  const first = long.stops[0], t2 = L.cards.get('T-2');
  assert.equal(first.x, t2.x + CARD_W / 2);
  assert.equal(first.y, t2.y + CARD_H);
});

test('a question sits just above the task that needs its answer, not rows away', () => {
  const { nodes, edges } = plan();
  const L = layoutFlow(nodes, edges);
  assert.equal(L.cards.get('Q-5').row, L.cards.get('T-4').row - 1);
  assert.equal(L.cards.get('D-1').row, 0);
  assert.equal(L.cards.get('T-6').row, L.cards.get('T-4').row + 1);
});

test('chains sit side by side, the one that needs you first; loose items go last under a heading', () => {
  const nodes = [node('T-1'), node('T-2'), node('Q-3', { rank: 3 }), node('T-4'), node('N-5'), node('Q-6')];
  const edges = [link('T-1', 'T-2'), link('Q-3', 'T-4')];
  const L = layoutFlow(nodes, edges, { cols: 2 });
  const right = (id) => L.cards.get(id).x + CARD_W;
  assert.ok(right('Q-3') <= L.cards.get('T-1').x, 'the chain that needs you comes first');
  assert.deepEqual(['Q-3', 'T-1', 'N-5'].map((id) => L.cards.get(id).chain), [0, 1, 2]);
  assert.ok(L.single && L.single.x >= Math.max(right('T-1'), right('T-2')));
  assert.ok(L.cards.get('N-5').y > L.single.y, 'the heading sits above the loose cards');
  assert.equal(L.cards.get('N-5').y, L.cards.get('Q-6').y, 'two loose cards fit in one row');
  assert.ok(L.width >= right('Q-6') - 0.01);

  const alone = layoutFlow([node('Q-1'), node('Q-2')], []);
  assert.equal(alone.single, null, 'no heading when nothing is linked at all');
  assert.equal(alone.cards.get('Q-1').y, 0);
});

test('a loop between items still lays out', () => {
  const L = layoutFlow([node('T-1'), node('T-2')], [link('T-1', 'T-2'), link('T-2', 'T-1')]);
  assert.equal(L.cards.size, 2);
  assert.equal(L.edges.length, 2);
});

test('arrows and cards say where things stand in words', () => {
  assert.equal(edgeLabel({ kind: 'question', status: 'open' }), 'needs answer');
  assert.equal(edgeLabel({ kind: 'decision', status: 'open' }), 'needs decision');
  assert.equal(edgeLabel({ kind: 'task', status: 'in_progress' }), 'then');
  assert.equal(edgeLabel({ kind: 'task', status: 'resolved', closed: true }), 'done');
  assert.equal(edgeLabel({ kind: 'question', status: 'resolved', closed: true }), 'answered');
  assert.equal(statusOf({ kind: 'question', status: 'open', needsMe: true }).text, 'Needs your answer');
  assert.equal(statusOf({ kind: 'task', status: 'open', blocked: true, blockedBy: ['T-2', 'Q-5'] }).text, 'Waiting on T-2, Q-5');
  assert.equal(statusOf({ kind: 'task', status: 'open', ready: true }).cls, 'next');
  assert.equal(statusOf({ kind: 'task', status: 'open', needsMe: true, blocked: true, blockedBy: ['T-2'] }).text, 'Waiting on T-2', 'yours but held up: say by what');
  assert.equal(statusOf({ kind: 'task', goal: true, progress: { done: 2, total: 5 } }).text, '2 of 5 done');
});
