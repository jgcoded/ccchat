// `ccchat plan apply`: lay out (or update) a whole plan from one JSON file.
//
// The orchestrating agent keeps its plan as a file and re-applies it whenever things change
// (a decision came back, a task finished, the approach moved). Applying is idempotent: items are
// found again by their key, only what changed is written, and the same file twice writes nothing.
//
//   {
//     "id": "T-7KQ2M",                 optional: the plan to update (else: same title, else new)
//     "title": "Ship agent status",
//     "body": "Goal, approach, risks. Markdown; this is the plan itself.",
//     "items": [
//       { "key": "db", "kind": "decision", "title": "SQLite or Postgres?", "options": ["SQLite", "Postgres"] },
//       { "key": "schema", "title": "Write the schema", "to": "codex", "after": ["db"] },
//       { "key": "api", "title": "API endpoints", "after": ["schema", "Q-AB12C"] },
//       { "id": "T-ZZ9Y1" },             adopt an existing item into the plan
//       { "key": "old-idea", "cancel": true }
//     ]
//   }
//
// Item fields: key, id, kind (default task), title, body, to (default: nobody, so the plan's
// owner holds it until handing it out; questions and decisions default to "me"), priority,
// blocking, options, after (keys or ids; also "depends_on"), cancel. "after", when given, is the
// complete list: links it doesn't name are removed. Items left out of the file are not touched.

import {
  KINDS, PRIORITIES, HUMAN, LIMITS, PLAN_TAG, makeEvent, newItemId, normalizeId, planTags, withoutPlanTags,
} from '../web/model.js';

export class PlanError extends Error {}

const ID_RE = /^[A-Z]-[0-9A-Z]{5}$/;
const KEY_RE = /^[a-z0-9][a-z0-9_.-]{0,63}$/i;
const ACTOR_RE = /^[a-z0-9][a-z0-9_.-]{0,31}$/;
const sameSet = (a, b) => a.length === b.length && a.every((x) => b.includes(x));

/** A starting point for `ccchat plan template`. */
export const PLAN_TEMPLATE = {
  title: 'What this plan delivers, in one line',
  body: '## Goal\n...\n\n## Approach\n...\n\n## Risks / open questions\n...',
  items: [
    { key: 'choose-store', kind: 'decision', title: 'SQLite or Postgres for the queue?', options: ['SQLite', 'Postgres'], body: 'Context and my recommendation' },
    { key: 'schema', title: 'Write the queue schema', to: 'codex', after: ['choose-store'] },
    { key: 'worker', title: 'Queue worker with retries', after: ['schema'] },
    { key: 'docs', title: 'Document the queue', to: 'copilot', after: ['worker'] },
  ],
};

/**
 * Events that make the plan in `state` match `spec`. Throws PlanError (nothing written) when the
 * file is wrong: unknown references, a dependency cycle, bad fields.
 * Returns { rootId, created: bool, events, summary }.
 */
export function planEvents(state, spec, { actor, project, branch = '', worktree = '', planId = null, now = Date.now() }) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw new PlanError('the plan must be a JSON object: {"title": "...", "items": [...]}');
  const items = spec.items ?? [];
  if (!Array.isArray(items)) throw new PlanError('"items" must be a list');
  if (spec.priority != null && !PRIORITIES.includes(spec.priority)) throw new PlanError(`"priority" must be one of ${PRIORITIES.join(', ')}`);
  let ts = now;
  const tick = () => ts++;
  const events = [];
  const summary = { created: [], updated: [], cancelled: [], linked: [], unlinked: [], untouched: [] };
  const title = String(spec.title ?? '').trim();
  if (title.length > LIMITS.title) throw new PlanError(`"title" is longer than ${LIMITS.title} characters`);

  // ---- the goal
  const wanted = planId || spec.id;
  let root = null;
  if (wanted) {
    root = state.items.get(normalizeId(wanted)) || null;
    if (!root) throw new PlanError(`no plan ${normalizeId(wanted)}`);
    if (!root.is_plan) throw new PlanError(`${root.id} is not a plan`);
  } else if (title) {
    root = [...state.items.values()].find((i) => i.is_plan && !i.closed && i.from === actor && i.project === project && i.title === title) || null;
  }
  if (!root && !title) throw new PlanError('a new plan needs a "title"');
  const rootId = root ? root.id : newItemId('task');
  // New items go where the plan lives, even when it is updated from another checkout.
  if (root) project = root.project;
  if (!root) {
    events.push(makeEvent(actor, 'item.create', {
      id: rootId, kind: 'task', title, body: String(spec.body ?? ''), project, branch, worktree, to: [actor], priority: spec.priority || 'normal', tags: [PLAN_TAG],
    }, tick()));
    summary.created.push(rootId);
  } else {
    const set = {};
    if (title && title !== root.title) set.title = title;
    if (spec.body != null && String(spec.body) !== root.body) set.body = String(spec.body);
    if (spec.priority && spec.priority !== root.priority) set.priority = spec.priority;
    if (Object.keys(set).length) {
      events.push(makeEvent(actor, 'item.update', { id: rootId, set }, tick()));
      summary.updated.push(rootId);
    }
  }

  // ---- which item each entry means
  const members = [...state.items.values()].filter((i) => i.plan === rootId);
  const byKey = new Map(members.filter((i) => i.plan_key).map((i) => [i.plan_key, i]));
  // key -> id: every key the plan already has (a file may list only what changes), then the file's
  const idOf = new Map([...byKey].map(([k, i]) => [k, i.id]));
  const specs = [];
  const keys = new Set();
  for (const [n, raw] of items.entries()) {
    const where = `items[${n}]${raw?.key ? ` ("${raw.key}")` : ''}`;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new PlanError(`${where}: each item must be an object`);
    const key = raw.key != null ? String(raw.key) : null;
    if (key != null && !KEY_RE.test(key)) throw new PlanError(`${where}: a key is letters, digits, "-", "_" or "." (at most 64)`);
    if (key == null && raw.id == null) throw new PlanError(`${where}: give it a "key" (a short stable name like "api") or the "id" of an existing item`);
    if (key != null && keys.has(key)) throw new PlanError(`${where}: the key "${key}" is used twice`);
    if (key != null) keys.add(key);
    let item = null;
    if (raw.id != null) {
      item = state.items.get(normalizeId(raw.id)) || null;
      if (!item) throw new PlanError(`${where}: no item ${normalizeId(raw.id)}`);
      if (item.id === rootId) throw new PlanError(`${where}: that is the plan itself`);
    } else item = byKey.get(key) || null;
    if (raw.kind != null && !KINDS[raw.kind]) throw new PlanError(`${where}: "kind" must be one of ${Object.keys(KINDS).join(', ')}`);
    if (item && raw.kind && raw.kind !== item.kind) throw new PlanError(`${where}: ${item.id} is a ${item.kind}; an item's kind can't change`);
    const kind = item?.kind || raw.kind || 'task';
    const t = raw.title != null ? String(raw.title).trim() : '';
    if (!item && !raw.cancel && !t) throw new PlanError(`${where}: a new item needs a "title"`);
    if (t.length > LIMITS.title) throw new PlanError(`${where}: "title" is longer than ${LIMITS.title} characters`);
    if (raw.priority != null && !PRIORITIES.includes(raw.priority)) throw new PlanError(`${where}: "priority" must be one of ${PRIORITIES.join(', ')}`);
    let to = null;
    if (raw.to != null) {
      to = (Array.isArray(raw.to) ? raw.to : String(raw.to).split(',')).map((x) => String(x).trim().toLowerCase()).filter(Boolean);
      const bad = to.find((x) => !ACTOR_RE.test(x));
      if (bad) throw new PlanError(`${where}: "${bad}" is not a name to send it to`);
    }
    if (raw.options != null && !(Array.isArray(raw.options) && raw.options.length <= LIMITS.options && raw.options.every((o) => typeof o === 'string' && o.length <= 500))) {
      throw new PlanError(`${where}: "options" must be a list of at most ${LIMITS.options} short strings`);
    }
    if (!item && raw.cancel) continue; // dropping something that was never created
    const id = item ? item.id : newItemId(kind);
    if (key != null) idOf.set(key, id);
    specs.push({ raw, key, item, kind, id, where, title: t, to });
  }

  // ---- create and update
  const cancelled = new Set();
  for (const sp of specs) {
    const { raw, item, kind, id, key } = sp;
    if (!item) {
      events.push(makeEvent(actor, 'item.create', {
        id, kind, title: sp.title, body: String(raw.body ?? ''), project, branch, worktree,
        to: sp.to ?? (kind === 'task' ? [] : [HUMAN]), priority: raw.priority || 'normal', blocking: !!raw.blocking,
        options: raw.options || [], tags: planTags(rootId, key),
      }, tick()));
      summary.created.push(id);
      continue;
    }
    const set = {};
    const tags = [...withoutPlanTags(item.tags), ...planTags(rootId, key ?? item.plan_key)];
    if (JSON.stringify(tags) !== JSON.stringify(item.tags)) set.tags = tags;
    if (sp.title && sp.title !== item.title) set.title = sp.title;
    if (raw.body != null && String(raw.body) !== item.body) set.body = String(raw.body);
    if (sp.to && !sameSet(sp.to, item.to)) set.to = sp.to;
    if (raw.priority && raw.priority !== item.priority) set.priority = raw.priority;
    if (raw.blocking != null && !!raw.blocking !== item.blocking) set.blocking = !!raw.blocking;
    if (raw.options && !item.closed && JSON.stringify(raw.options) !== JSON.stringify(item.options)) set.options = raw.options;
    if (raw.cancel && !item.closed) Object.assign(set, { status: 'cancelled', resolution: 'Dropped from the plan' });
    if (raw.cancel || item.status === 'cancelled') cancelled.add(id);
    if (Object.keys(set).length) {
      events.push(makeEvent(actor, 'item.update', { id, set }, tick()));
      (set.status === 'cancelled' ? summary.cancelled : summary.updated).push(id);
    }
  }
  const listed = new Set(specs.map((s) => s.id));
  for (const m of members) {
    if (m.status === 'cancelled') cancelled.add(m.id);
    if (!listed.has(m.id) && !m.closed) summary.untouched.push(m.id);
  }

  // ---- dependencies: what each entry says, then the goal depends on whatever nothing else needs
  const deps = new Map([...state.items.values()].map((i) => [i.id, new Set(i.depends_on)]));
  const ref = (r, where) => {
    const s = String(r);
    if (idOf.has(s)) return idOf.get(s);
    const id = normalizeId(s);
    if (ID_RE.test(id) && state.items.has(id)) return id;
    throw new PlanError(`${where}: "${s}" is neither a key in this plan nor an existing item id`);
  };
  const link = (from, to) => {
    events.push(makeEvent(actor, 'edge.add', { from, to, type: 'depends_on' }, tick()));
    summary.linked.push(`${from}→${to}`);
  };
  const unlink = (from, to) => {
    events.push(makeEvent(actor, 'edge.remove', { from, to, type: 'depends_on' }, tick()));
    summary.unlinked.push(`${from}→${to}`);
  };
  for (const sp of specs) {
    if (!deps.has(sp.id)) deps.set(sp.id, new Set());
    const after = sp.raw.after ?? sp.raw.depends_on;
    if (after == null) continue;
    if (!Array.isArray(after)) throw new PlanError(`${sp.where}: "after" must be a list of keys or ids`);
    const want = new Set(after.map((r) => ref(r, sp.where)));
    if (want.has(sp.id)) throw new PlanError(`${sp.where}: an item can't come after itself`);
    if (want.has(rootId)) throw new PlanError(`${sp.where}: nothing in a plan can wait for the plan itself`);
    const cur = deps.get(sp.id);
    for (const d of want) if (!cur.has(d)) link(sp.id, d);
    for (const d of cur) if (!want.has(d)) unlink(sp.id, d);
    deps.set(sp.id, want);
  }
  const memberIds = new Set([...members.map((m) => m.id), ...specs.map((s) => s.id)]);
  const live = [...memberIds].filter((id) => !cancelled.has(id));
  const needed = new Set(live.flatMap((id) => [...(deps.get(id) || [])]));
  const goalCur = deps.get(rootId) || new Set();
  const goalWant = new Set(live.filter((id) => !needed.has(id)));
  for (const d of goalCur) if (!memberIds.has(d)) goalWant.add(d); // links to outside items someone added by hand stay
  for (const d of goalWant) if (!goalCur.has(d)) link(rootId, d);
  for (const d of goalCur) if (!goalWant.has(d)) unlink(rootId, d);
  deps.set(rootId, goalWant);

  const cycle = findCycle(deps);
  if (cycle) throw new PlanError(`that would make a dependency loop: ${cycle.join(' → ')}`);
  return { rootId, created: !root, events, summary };
}

/** A dependency loop in id -> Set(dep ids), as a path that starts and ends on the same id, or null. */
export function findCycle(deps) {
  const state = new Map(); // id -> 1 visiting, 2 done
  const stack = [];
  const visit = (id) => {
    state.set(id, 1);
    stack.push(id);
    for (const d of deps.get(id) || []) {
      if (state.get(d) === 1) return [...stack.slice(stack.indexOf(d)), d];
      if (!state.has(d)) {
        const c = visit(d);
        if (c) return c;
      }
    }
    stack.pop();
    state.set(id, 2);
    return null;
  };
  for (const id of deps.keys()) {
    if (state.has(id)) continue;
    const c = visit(id);
    if (c) return c;
  }
  return null;
}
