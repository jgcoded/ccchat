// ccchat shared model.
//
// This one file runs in three places: the CLI (Node), the Cloudflare Worker,
// and the browser UI. Everything is an append-only event log; the current
// state (items, threads, dependency graph) is derived by replaying events in
// (ts, id) order. That makes sync trivial: merge logs, rebuild.
//
// No dependencies. Keep it pure.

export const AGENTS = ['claude', 'codex', 'copilot'];
export const HUMAN = 'me';
export const DEFAULT_ACTORS = [HUMAN, ...AGENTS];

export const KINDS = {
  question: { prefix: 'Q', label: 'Question', verb: 'Answer', done: 'Answered' },
  decision: { prefix: 'D', label: 'Decision', verb: 'Decide', done: 'Decided' },
  blocker: { prefix: 'B', label: 'Blocker', verb: 'Unblock', done: 'Unblocked' },
  task: { prefix: 'T', label: 'Task', verb: 'Complete', done: 'Done' },
  note: { prefix: 'N', label: 'Note', verb: 'Acknowledge', done: 'Acknowledged' },
};
export const STATUSES = ['open', 'in_progress', 'resolved', 'cancelled'];
export const CLOSED = new Set(['resolved', 'cancelled']);
export const PRIORITIES = ['low', 'normal', 'high', 'urgent'];
export const PRIORITY_RANK = { low: 0, normal: 1, high: 2, urgent: 3 };
export const EVENT_TYPES = ['item.create', 'item.update', 'message.add', 'edge.add', 'edge.remove', 'attachment.add'];
const UPDATABLE = ['title', 'body', 'to', 'priority', 'status', 'resolution', 'chosen_option', 'options', 'tags', 'project', 'blocking'];

export const LIMITS = {
  title: 300,
  body: 100_000,
  attachment: 8_000_000, // bytes; the Worker stores anything over 1.5 MB in chunks (DO values max out at 2 MB)
  options: 12,
};

// ---------------------------------------------------------------- mentions

const MENTION_RE = /(^|[^\w@./-])@([a-z0-9][a-z0-9_.-]{0,31})/gi;

/**
 * "@codex can you…" -> ['codex']. Only known actors (plus the groups "agents" and "all")
 * count, so e-mail addresses and handles of strangers are ignored. A message that mentions
 * someone goes to just them: only they get it as new activity, and the item waits on them.
 */
export function parseMentions(text, actors = DEFAULT_ACTORS) {
  const known = new Set([...actors, 'all', 'agents']);
  const out = [];
  for (const m of String(text || '').matchAll(MENTION_RE)) {
    const name = m[2].toLowerCase().replace(/[.-]+$/, '');
    if (known.has(name) && !out.includes(name)) out.push(name);
  }
  return out;
}

// ---------------------------------------------------------------- ids

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export function randomId(n) {
  const bytes = crypto.getRandomValues(new Uint8Array(n));
  let s = '';
  for (const b of bytes) s += CROCKFORD[b & 31];
  return s;
}
export function newItemId(kind) {
  const k = KINDS[kind];
  if (!k) throw new Error(`unknown kind "${kind}" (expected ${Object.keys(KINDS).join(', ')})`);
  return `${k.prefix}-${randomId(5)}`;
}
export const newMessageId = () => 'M-' + randomId(8);
export const newAttachmentId = () => 'A-' + randomId(8);
export const newEventId = () => 'e-' + Date.now().toString(36) + '-' + randomId(8);

/** Normalise user-typed ids: "d-7kq2m" -> "D-7KQ2M". */
export function normalizeId(id) {
  return String(id || '').trim().toUpperCase().replace(/^([A-Z])[-_ ]?/, '$1-');
}

export function makeEvent(actor, type, data, ts = Date.now()) {
  return { id: newEventId(), ts, actor, type, data };
}

// ---------------------------------------------------------------- validation

const isStr = (v, max = Infinity) => typeof v === 'string' && v.length <= max;
const isActor = (v) => typeof v === 'string' && /^[a-z0-9][a-z0-9_.-]{0,31}$/.test(v);

/** Returns null when valid, otherwise an error string. */
export function validateEvent(e) {
  if (!e || typeof e !== 'object') return 'event must be an object';
  if (!isStr(e.id, 64) || !e.id) return 'event.id required';
  if (!Number.isFinite(e.ts)) return 'event.ts must be a number';
  if (!isActor(e.actor)) return `bad actor "${e.actor}"`;
  if (!EVENT_TYPES.includes(e.type)) return `unknown event type "${e.type}"`;
  const d = e.data;
  if (!d || typeof d !== 'object') return 'event.data required';
  switch (e.type) {
    case 'item.create':
      if (!isStr(d.id, 32) || !d.id) return 'item id required';
      if (!KINDS[d.kind]) return `unknown kind "${d.kind}"`;
      if (!isStr(d.title, LIMITS.title) || !d.title.trim()) return 'title required (max 300 chars)';
      if (d.body != null && !isStr(d.body, LIMITS.body)) return 'body too long';
      if (d.project != null && !isStr(d.project, 200)) return 'project too long';
      if (d.branch != null && !isStr(d.branch, 200)) return 'branch too long';
      if (d.to != null && !(Array.isArray(d.to) && d.to.every(isActor))) return 'to must be a list of actor names';
      if (d.priority != null && !PRIORITIES.includes(d.priority)) return 'bad priority';
      if (d.options != null && !(Array.isArray(d.options) && d.options.length <= LIMITS.options && d.options.every((o) => isStr(o, 500)))) return 'bad options';
      return null;
    case 'item.update':
      if (!isStr(d.id, 32)) return 'item id required';
      if (!d.set || typeof d.set !== 'object') return 'set required';
      for (const k of Object.keys(d.set)) if (!UPDATABLE.includes(k)) return `field "${k}" is not updatable`;
      if (d.set.status != null && !STATUSES.includes(d.set.status)) return 'bad status';
      if (d.set.priority != null && !PRIORITIES.includes(d.set.priority)) return 'bad priority';
      if (d.set.to != null && !(Array.isArray(d.set.to) && d.set.to.every(isActor))) return 'bad to';
      return null;
    case 'message.add':
      if (!isStr(d.id, 32) || !isStr(d.item_id, 32)) return 'message id and item_id required';
      if (!isStr(d.body ?? '', LIMITS.body)) return 'message too long';
      if (d.system != null && typeof d.system !== 'boolean') return 'system must be true or false';
      return null;
    case 'edge.add':
    case 'edge.remove':
      if (!isStr(d.from, 32) || !isStr(d.to, 32)) return 'edge from/to required';
      if (d.from === d.to) return 'an item cannot depend on itself';
      return null;
    case 'attachment.add':
      if (!isStr(d.id, 32) || !isStr(d.item_id, 32) || !isStr(d.name, 255)) return 'attachment id, item_id, name required';
      if (!Number.isFinite(d.size) || d.size > LIMITS.attachment) return 'attachment too large';
      return null;
  }
  return null;
}

// ---------------------------------------------------------------- reducer

export function compareEvents(a, b) {
  return a.ts - b.ts || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function emptyState() {
  return {
    items: new Map(), // id -> item
    messages: new Map(), // id -> message
    attachments: new Map(), // id -> attachment meta
    edges: new Map(), // "from>to" -> {from, to, type, created_at, by}
    actors: new Set(DEFAULT_ACTORS),
    projects: new Set(),
    orphans: [], // updates that arrived before their item (clock skew)
    eventCount: 0,
    lastTs: 0,
  };
}

function applyEvent(s, e) {
  const d = e.data || {};
  s.eventCount++;
  s.lastTs = Math.max(s.lastTs, e.ts);
  s.actors.add(e.actor);
  switch (e.type) {
    case 'item.create': {
      if (s.items.has(d.id)) return;
      const item = {
        id: d.id,
        kind: d.kind,
        title: d.title,
        body: d.body || '',
        project: d.project || 'default',
        branch: d.branch || '',
        worktree: d.worktree || '',
        from: e.actor,
        to: d.to || [],
        priority: d.priority || 'normal',
        blocking: !!d.blocking,
        options: d.options || [],
        tags: d.tags || [],
        status: 'open',
        resolution: null,
        chosen_option: null,
        resolved_by: null,
        resolved_at: null,
        created_at: e.ts,
        updated_at: e.ts,
        last_activity: e.ts,
        last_speaker: e.actor,
        last_mentions: [],
        reply_to: null,
        messages: [],
        attachments: [],
        seq: e._rowid ?? e.seq ?? null,
      };
      for (const a of item.to) s.actors.add(a);
      s.items.set(item.id, item);
      s.projects.add(item.project);
      for (const dep of d.depends_on || []) {
        s.edges.set(`${item.id}>${dep}`, { from: item.id, to: dep, type: 'depends_on', created_at: e.ts, by: e.actor });
      }
      // replay updates that arrived before this create
      const pending = s.orphans.filter((o) => o.data.id === d.id || o.data.item_id === d.id);
      if (pending.length) {
        s.orphans = s.orphans.filter((o) => !pending.includes(o));
        for (const o of pending) applyEvent(s, o);
      }
      return;
    }
    case 'item.update': {
      const item = s.items.get(d.id);
      if (!item) return void s.orphans.push(e);
      for (const [k, v] of Object.entries(d.set)) item[k] = v;
      if (d.set.to) for (const a of d.set.to) s.actors.add(a);
      if (d.set.project) s.projects.add(d.set.project);
      if (d.set.status) {
        if (CLOSED.has(d.set.status)) {
          item.resolved_by = e.actor;
          item.resolved_at = e.ts;
        } else {
          item.resolved_by = null;
          item.resolved_at = null;
        }
      }
      item.updated_at = e.ts;
      item.last_activity = Math.max(item.last_activity, e.ts);
      return;
    }
    case 'message.add': {
      if (s.messages.has(d.id)) return;
      const item = s.items.get(d.item_id);
      if (!item) return void s.orphans.push(e);
      // system: bookkeeping such as "woke codex". Shown in the thread, but it is nobody's turn
      // because of it, and it mentions no one.
      const system = d.system === true;
      const m = {
        id: d.id,
        item_id: d.item_id,
        author: e.actor,
        body: d.body || '',
        attachments: d.attachments || [],
        mentions: system ? [] : parseMentions(d.body, s.actors),
        system,
        ts: e.ts,
        seq: e._rowid ?? e.seq ?? null,
      };
      s.messages.set(m.id, m);
      item.messages.push(m);
      item.last_activity = Math.max(item.last_activity, e.ts);
      if (!system) {
        // Answering a mention without mentioning anyone hands the ball back to whoever asked.
        const asked = expandTo(item.last_mentions, item.last_speaker, s.actors);
        item.reply_to = !m.mentions.length && asked.includes(e.actor) && item.last_speaker !== e.actor ? item.last_speaker : null;
        item.last_speaker = e.actor;
        item.last_mentions = m.mentions;
      }
      return;
    }
    case 'edge.add':
      s.edges.set(`${d.from}>${d.to}`, { from: d.from, to: d.to, type: d.type || 'depends_on', created_at: e.ts, by: e.actor });
      return;
    case 'edge.remove':
      s.edges.delete(`${d.from}>${d.to}`);
      return;
    case 'attachment.add': {
      if (s.attachments.has(d.id)) return;
      const item = s.items.get(d.item_id);
      if (!item) return void s.orphans.push(e);
      const a = { id: d.id, item_id: d.item_id, message_id: d.message_id || null, name: d.name, mime: d.mime || 'application/octet-stream', size: d.size, by: e.actor, ts: e.ts };
      s.attachments.set(a.id, a);
      item.attachments.push(a);
      return;
    }
  }
}

/** Expand "all" and drop the speaker. */
export function expandTo(to, exclude, actors = DEFAULT_ACTORS) {
  const out = new Set();
  for (const a of to || []) {
    if (a === 'all' || a === 'agents') for (const x of actors) { if (a === 'all' || x !== HUMAN) out.add(x); }
    else out.add(a);
  }
  out.delete('all');
  out.delete('agents');
  if (exclude) out.delete(exclude);
  return [...out];
}

/**
 * Who has the ball? Questions/decisions/blockers ping-pong between the
 * creator and the addressees. Tasks stay with the assignees. Notes never wait.
 */
function computeWaitingOn(item, actors, blocked) {
  if (CLOSED.has(item.status)) return [];
  if (item.kind === 'note') return [];
  const to = expandTo(item.to, null, actors);
  const last = item.last_speaker;
  // "@codex what do you think?" hands the ball to codex, and codex's answer hands it back
  // (a task also stays with its assignees).
  const mentioned = expandTo(item.last_mentions, last, actors);
  const back = item.reply_to && item.reply_to !== last ? [item.reply_to] : [];
  if (item.kind === 'task') {
    const owners = to.length ? to : [item.from];
    return [...new Set([...owners, ...mentioned, ...back])];
  }
  if (mentioned.length) return mentioned;
  if (back.length) return back;
  if (last !== item.from && to.includes(last)) return [item.from];
  const waiting = to.filter((a) => a !== last);
  return waiting.length ? waiting : blocked ? [] : [item.from];
}

/** Build the full derived state from a list of events (any order). */
export function buildState(events) {
  const s = emptyState();
  const sorted = [...events].sort(compareEvents);
  for (const e of sorted) applyEvent(s, e);
  return derive(s);
}

function derive(s) {
  const actors = [...s.actors].filter((a) => a !== 'all' && a !== 'agents');
  for (const item of s.items.values()) {
    item.depends_on = [];
    item.dependents = [];
  }
  for (const edge of s.edges.values()) {
    const a = s.items.get(edge.from);
    const b = s.items.get(edge.to);
    if (a && b) {
      a.depends_on.push(b.id);
      b.dependents.push(a.id);
    }
  }
  for (const item of s.items.values()) {
    item.blocked_by = item.depends_on.filter((id) => !CLOSED.has(s.items.get(id).status));
    item.is_blocked = item.blocked_by.length > 0 && !CLOSED.has(item.status);
    item.closed = CLOSED.has(item.status);
    item.waiting_on = computeWaitingOn(item, actors, item.is_blocked);
  }
  // Impact: how many open items (transitively) wait on this one.
  // Depth: longest chain of dependencies beneath this item (for graph layout).
  const depthMemo = new Map();
  const depth = (id, seen) => {
    if (depthMemo.has(id)) return depthMemo.get(id);
    if (seen.has(id)) return 0; // cycle guard
    seen.add(id);
    const it = s.items.get(id);
    let dd = 0;
    for (const dep of it.depends_on) dd = Math.max(dd, 1 + depth(dep, seen));
    seen.delete(id);
    depthMemo.set(id, dd);
    return dd;
  };
  for (const item of s.items.values()) {
    item.depth = depth(item.id, new Set());
    const seen = new Set();
    const stack = [...item.dependents];
    while (stack.length) {
      const id = stack.pop();
      if (seen.has(id)) continue;
      seen.add(id);
      const it = s.items.get(id);
      if (!it.closed) stack.push(...it.dependents);
    }
    item.unblocks = [...seen].filter((id) => !s.items.get(id).closed).length;
  }
  return {
    items: s.items,
    messages: s.messages,
    attachments: s.attachments,
    edges: [...s.edges.values()].filter((e) => s.items.has(e.from) && s.items.has(e.to)),
    actors,
    projects: [...s.projects].sort(),
    eventCount: s.eventCount,
    lastTs: s.lastTs,
  };
}

// ---------------------------------------------------------------- queries

/** Sort for "what should I look at first": urgency, then impact, then age. */
export function byImpact(a, b) {
  return (
    PRIORITY_RANK[b.priority] - PRIORITY_RANK[a.priority] ||
    Number(b.blocking) - Number(a.blocking) ||
    b.unblocks - a.unblocks ||
    a.created_at - b.created_at
  );
}

export function filterItems(state, { project, status = 'open', kind, to, from, waitingOn, involving } = {}) {
  let list = [...state.items.values()];
  if (project && project !== '*') list = list.filter((i) => i.project === project);
  if (status === 'open') list = list.filter((i) => !i.closed);
  else if (status === 'closed') list = list.filter((i) => i.closed);
  else if (status && status !== 'all') list = list.filter((i) => i.status === status);
  if (kind) list = list.filter((i) => i.kind === kind);
  if (to) list = list.filter((i) => expandTo(i.to, null, state.actors).includes(to));
  if (from) list = list.filter((i) => i.from === from);
  if (waitingOn) list = list.filter((i) => i.waiting_on.includes(waitingOn));
  if (involving) list = list.filter((i) => isInvolved(i, involving, state.actors));
  return list;
}

export function isInvolved(item, actor, actors) {
  return (
    item.from === actor ||
    expandTo(item.to, null, actors).includes(actor) ||
    item.messages.some((m) => m.author === actor || (m.mentions?.length && expandTo(m.mentions, null, actors).includes(actor)))
  );
}

/** A message that @mentions anyone is addressed to just them. */
export function messageIsFor(message, actor, actors) {
  if (!message || message.system) return false;
  return !message.mentions?.length || expandTo(message.mentions, null, actors).includes(actor);
}

export function age(ts, now = Date.now()) {
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86400)}d`;
}

export function statusLabel(item) {
  if (item.status === 'resolved') return KINDS[item.kind].done;
  if (item.status === 'cancelled') return 'Cancelled';
  if (item.is_blocked) return 'Blocked';
  if (item.status === 'in_progress') return 'In progress';
  return 'Open';
}
