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
export const EVENT_TYPES = ['item.create', 'item.update', 'message.add', 'edge.add', 'edge.remove', 'attachment.add', 'agent.status'];
// What an agent session is doing right now (see agent.status below and agentStatus()).
//   working    busy on a turn: you prompted it, its stop hook woke it, or it said so (`ccchat status`)
//   listening  its turn ended and its stop hook is holding the session open: a reply reaches it at once
//   idle       its turn ended and nothing is listening (`ccchat watch` can still start a run)
export const AGENT_STATES = ['working', 'listening', 'idle'];
const UPDATABLE = ['title', 'body', 'to', 'priority', 'status', 'resolution', 'chosen_option', 'options', 'tags', 'project', 'blocking'];

export const LIMITS = {
  title: 300,
  body: 100_000,
  attachment: 8_000_000, // bytes; the Worker stores anything over 1.5 MB in chunks (DO values max out at 2 MB)
  options: 12,
  status: 500,
  label: 200, // a label on an attachment: "Header at 375px, after the fix"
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

// ---------------------------------------------------------------- plans
//
// A plan is the orchestrating agent's map of the work: a goal task tagged "plan" (its body is the
// plan itself), and member items tagged "plan:<goal id>" (plus "key:<name>", the stable name
// `ccchat plan apply` uses to find them again). The goal depends on the members nothing else in
// the plan depends on, so the graph flows into it, and it unblocks once the work is done. The
// goal's author owns the plan: they hear when a member is added, started or finished.

export const PLAN_TAG = 'plan';
const tagValue = (tags, prefix) => {
  const t = (tags || []).find((x) => typeof x === 'string' && x.startsWith(prefix));
  return t ? t.slice(prefix.length) : null;
};
export const planTags = (rootId, key) => [`plan:${rootId}`, ...(key ? [`key:${key}`] : [])];
export const withoutPlanTags = (tags) => (tags || []).filter((t) => !/^(plan:|key:)/.test(t));

// ---------------------------------------------------------------- pings
//
// "Hey codex, what's the latest?" A ping is a question tagged "ping", to one agent. Being a
// question waiting on the agent, it reaches it the way any news does: its stop hook (if it is
// listening), `ccchat watch` (if nothing is open), or its next `ccchat inbox`. When the agent
// sees it, ccchat posts a "seen" receipt; its reply or answer closes the loop. One open ping per
// sender, agent and repo: pinging again adds to it.

export const PING_TAG = 'ping';
export const PING_TEXT = "What's the latest?";

// A decision about how something looks: asked with pictures (`--look -f a.png -f b.png`), and
// the human can answer "show me first".
export const LOOK_TAG = 'look';
export const SHOW_ME_TEXT = 'Show me first: attach a screenshot or mockup of each option (ccchat attach ID shot.png), then ask again.';

// ---------------------------------------------------------------- media

// Pictures, videos and recordings in an item are numbered per kind, in the order they were
// attached: Image 1, Image 2, Video 1, Audio 1. With six screenshots in a thread, "Image 4"
// says which one, in a message from an agent or from you. Each can also carry a label.
export const MEDIA_KINDS = { image: 'Image', video: 'Video', audio: 'Audio' };

/** 'image', 'video', 'audio' for media the web app plays inline, else null. SVG is not one (scripts). */
export function mediaKind(mime) {
  if (/^image\/(png|jpe?g|gif|webp)$/.test(mime || '')) return 'image';
  if (/^video\/(mp4|webm|ogg|quicktime|x-m4v)$/.test(mime || '')) return 'video';
  // browsers name some of these differently: .m4a is audio/x-m4a in Chrome on Windows
  if (/^audio\/(mpeg|mp3|mp4|x-m4a|aac|ogg|opus|wav|x-wav|wave|vnd\.wave|webm|flac|x-flac)$/.test(mime || '')) return 'audio';
  return null;
}

/** Give each media attachment its `media` kind, number `n` and `ref` ("Image 2"). Order: attached first, first. */
export function numberMedia(attachments) {
  const next = {};
  for (const a of [...attachments].sort(compareEvents)) {
    const kind = mediaKind(a.mime);
    if (!kind) continue;
    next[kind] = (next[kind] || 0) + 1;
    Object.assign(a, { media: kind, n: next[kind], ref: `${MEDIA_KINDS[kind]} ${next[kind]}` });
  }
  return attachments;
}

// How people write a reference: "Image 3", "image #3", "Fig. 3", "screenshot 3", "Video 1",
// "clip 1", "Audio 2", "recording 2".
const REF_WORDS = { image: 'image', img: 'image', fig: 'image', figure: 'image', screenshot: 'image', picture: 'image', video: 'video', clip: 'video', audio: 'audio', recording: 'audio' };
export const MEDIA_REF_RE = /\b(image|img|fig|figure|screenshot|picture|video|clip|audio|recording)\.?\s?#?(\d{1,3})\b/gi;

/** The attachment a reference like "Image 3" names in this item, or null. */
export function mediaByRef(item, word, n) {
  const kind = REF_WORDS[String(word).toLowerCase()];
  return item.attachments.find((a) => a.media === kind && a.n === Number(n)) || null;
}

// ---------------------------------------------------------------- duplicates

/** What the human gets asked: the kinds the duplicate guard compares. */
export const ASK_KINDS = ['question', 'decision', 'blocker'];
const STOP_WORDS = new Set(
  ('a an and are as at be but by can could do does did for from has have how i if in into is it its me my of on or our per ' +
    'should so than that the their them then there these this to us was we what when where which who why will with would you your ' +
    'yes no not ok okay please need needs want go use using get make').split(' '),
);
function titleWords(text) {
  const out = new Set();
  for (let w of String(text || '').toLowerCase().split(/[^a-z0-9]+/)) {
    if (!w || STOP_WORDS.has(w) || (w.length < 3 && !/^\d+$/.test(w))) continue;
    if (w.length > 4 && w.endsWith('s') && !w.endsWith('ss')) w = w.slice(0, -1);
    out.add(w);
  }
  return out;
}

/**
 * Open items in `project` that ask much the same as `title`: the title words they share, each
 * weighted by how rare it is among the project's titles (so "candy level" and "valley level"
 * don't match on "level"), over the smaller title's weight: two words of three in common is not
 * enough. Returns [{item, score}], best first.
 */
export function similarItems(state, { project, title, kinds = ASK_KINDS, threshold = 0.75 }) {
  const all = [...state.items.values()].filter((i) => i.project === project);
  const df = new Map();
  for (const i of all) for (const w of titleWords(i.title)) df.set(w, (df.get(w) || 0) + 1);
  const weight = (w) => Math.log(1 + (all.length + 1) / (1 + (df.get(w) || 0)));
  const total = (ws) => [...ws].reduce((n, w) => n + weight(w), 0);
  const mine = titleWords(title);
  const out = [];
  for (const i of all) {
    if (i.closed || i.is_ping || i.is_plan || !kinds.includes(i.kind)) continue;
    const theirs = titleWords(i.title);
    const shared = [...mine].filter((w) => theirs.has(w));
    if (shared.length < 2) continue;
    const score = total(shared) / Math.min(total(mine), total(theirs));
    if (score >= threshold) out.push({ item: i, score: Math.round(score * 100) / 100 });
  }
  return out.sort((a, b) => b.score - a.score);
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
      if (d.seen != null && typeof d.seen !== 'boolean') return 'seen must be true or false';
      if (d.quiet != null && typeof d.quiet !== 'boolean') return 'quiet must be true or false';
      if (d.progress != null && typeof d.progress !== 'boolean') return 'progress must be true or false';
      if (d.dispatched != null && typeof d.dispatched !== 'boolean') return 'dispatched must be true or false';
      if (d.commit != null && !isCommit(d.commit)) return 'commit must be {sha, branch?, subject?}';
      return null;
    case 'edge.add':
    case 'edge.remove':
      if (!isStr(d.from, 32) || !isStr(d.to, 32)) return 'edge from/to required';
      if (d.from === d.to) return 'an item cannot depend on itself';
      return null;
    case 'attachment.add':
      if (!isStr(d.id, 32) || !isStr(d.item_id, 32) || !isStr(d.name, 255)) return 'attachment id, item_id, name required';
      if (!Number.isFinite(d.size) || d.size > LIMITS.attachment) return 'attachment too large';
      if (d.label != null && !isStr(d.label, LIMITS.label)) return `attachment label too long (max ${LIMITS.label} chars)`;
      return null;
    case 'agent.status':
      if (!AGENT_STATES.includes(d.state)) return `state must be one of ${AGENT_STATES.join(', ')}`;
      if (d.text != null && !isStr(d.text, LIMITS.status)) return `status text too long (max ${LIMITS.status} chars)`;
      if (d.project != null && !isStr(d.project, 200)) return 'project too long';
      if (d.item_id != null && !isStr(d.item_id, 32)) return 'bad item_id';
      if (d.session_id != null && !isStr(d.session_id, 200)) return 'bad session_id';
      if (d.via != null && !isStr(d.via, 40)) return 'bad via';
      if (d.until != null && !Number.isFinite(d.until)) return 'until must be a number';
      if (d.branch != null && !isStr(d.branch, 200)) return 'branch too long';
      if (d.commit != null && !isCommit(d.commit)) return 'commit must be {sha, subject?, ts?}';
      return null;
  }
  return null;
}

/** {sha, branch?, subject?, ts?}: a commit an agent points at (its last one, or the one that finished a task). */
function isCommit(c) {
  return !!c && typeof c === 'object' && isStr(c.sha, 64) && /^[0-9a-f]{4,64}$/i.test(c.sha) &&
    (c.branch == null || isStr(c.branch, 200)) && (c.subject == null || isStr(c.subject, 300)) && (c.ts == null || Number.isFinite(c.ts));
}
const commitOf = (c) => (isCommit(c) ? { sha: c.sha, branch: c.branch || '', subject: c.subject || '', ts: c.ts ?? null } : null);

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
    presence: new Map(), // "actor|project" -> latest agent.status
    lastSeen: new Map(), // actor -> ts of their latest event
    eventCount: 0,
    lastTs: 0,
  };
}

function applyEvent(s, e) {
  const d = e.data || {};
  s.eventCount++;
  s.lastTs = Math.max(s.lastTs, e.ts);
  s.actors.add(e.actor);
  s.lastSeen.set(e.actor, Math.max(s.lastSeen.get(e.actor) || 0, e.ts));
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
        progress: null, // the latest progress line: {by, text, ts}
        commit: null, // the commit that finished it: {sha, branch, subject}
        dispatched: d.dispatched === true, // opened by a run `ccchat watch` started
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
      // progress: "ported 3 of 5 files". The item's latest progress line; like a system message it
      // is never news (wakes nobody) and changes nobody's turn.
      const system = d.system === true;
      const progress = !system && d.progress === true;
      const m = {
        id: d.id,
        item_id: d.item_id,
        author: e.actor,
        body: d.body || '',
        attachments: d.attachments || [],
        mentions: system || progress ? [] : parseMentions(d.body, s.actors),
        system,
        progress,
        dispatched: d.dispatched === true, // posted by a run `ccchat watch` started
        seen: system && d.seen === true, // a receipt: the author was shown this item
        commit: commitOf(d.commit),
        ts: e.ts,
        seq: e._rowid ?? e.seq ?? null,
      };
      s.messages.set(m.id, m);
      item.messages.push(m);
      item.last_activity = Math.max(item.last_activity, e.ts);
      if (progress && (!item.progress || e.ts >= item.progress.ts)) item.progress = { by: e.actor, text: m.body, ts: e.ts };
      if (m.commit) item.commit = m.commit;
      if (!system && !progress) {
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
      const a = { id: d.id, item_id: d.item_id, message_id: d.message_id || null, name: d.name, mime: d.mime || 'application/octet-stream', size: d.size, by: e.actor, ts: e.ts, label: d.label?.trim() || null };
      s.attachments.set(a.id, a);
      item.attachments.push(a);
      return;
    }
    case 'agent.status': {
      // One line per agent and repo; the newest wins. Each event stands on its own, so older
      // ones can be pruned from the log without changing the result.
      const project = d.project || '';
      s.presence.set(`${e.actor}|${project}`, {
        actor: e.actor,
        project,
        state: d.state,
        text: d.text || '',
        item_id: d.item_id || null,
        session_id: d.session_id || null,
        via: d.via || null,
        until: d.until ?? null,
        branch: d.branch || '',
        commit: commitOf(d.commit), // its checkout's last commit when it reported
        ts: e.ts,
      });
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
  // A ping the agent has answered is for your information: nobody's turn until you ping again.
  if (item.tags.includes(PING_TAG) && last !== item.from && !item.last_mentions.length) return [];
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
    numberMedia(item.attachments);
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
    item.is_plan = item.tags.includes(PLAN_TAG);
    item.is_ping = item.tags.includes(PING_TAG);
    item.plan_key = tagValue(item.tags, 'key:');
    // a task nobody has started and nothing holds up: the next thing someone can pick up
    item.ready = item.kind === 'task' && !item.is_plan && item.status === 'open' && !item.is_blocked;
  }
  for (const item of s.items.values()) {
    const root = s.items.get(tagValue(item.tags, 'plan:'));
    item.plan = root && root.is_plan && root !== item ? root.id : null;
    item.plan_owner = item.plan ? root.from : null;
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
    presence: [...s.presence.values()],
    lastSeen: s.lastSeen,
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
  if (!message || message.system || message.progress) return false;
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

// ---------------------------------------------------------------- agent status

export const AGENT_STATE_LABELS = { working: 'Working', listening: 'Listening', idle: 'Idle', unknown: 'No status yet' };
const STATE_RANK = { working: 3, listening: 2, idle: 1, unknown: 0 };
const DID = { question: 'answered', decision: 'decided', blocker: 'unblocked', task: 'finished', note: 'acknowledged' };
/** A "working" status with no news from the agent for this long gets a question mark. */
export const STALE_MS = 2 * 3600_000;

/** Every agent worth a row: the known three plus anyone else who shows up (never the human). */
export function agentNames(state) {
  return [...new Set([...AGENTS, ...state.actors])].filter((a) => a !== HUMAN && a !== 'all' && a !== 'agents');
}

/** A "listening" status lapses into "idle" once its stop hook has given up waiting. */
function liveSession(p, now) {
  if (p.state === 'listening' && p.until && now > p.until) return { ...p, state: 'idle', since: p.until };
  return { ...p, since: p.ts };
}

/**
 * What `actor` is up to, from its status lines and the items it is on.
 *   state/since/text  its liveliest session (working > listening > idle), or 'unknown'
 *   sessions          one per repo it reported from, liveliest first
 *   elsewhere         the same for other repos, when `project` narrows the view
 *   focus             the item its status names, else its most recently touched in-progress item
 *   doing             in-progress items it owns (any kind; a task's owners are its `to`)
 *   next              open tasks it owns that nobody has started, ready ones first
 *   asked             open questions/decisions/blockers waiting on it
 *   needsYou          open items it opened or last spoke on that wait on the human
 *   pings             open pings to it, latest ask first (see pingInfo)
 *   recent            its latest actions: opened, replied on, answered/decided/finished…
 */
export function agentStatus(state, actor, { project = '*', now = Date.now(), recentLimit = 5 } = {}) {
  const here = (p) => project === '*' || p === project;
  const liveliest = (a, b) => STATE_RANK[b.state] - STATE_RANK[a.state] || b.ts - a.ts;
  const mine = state.presence.filter((p) => p.actor === actor).map((p) => liveSession(p, now));
  const sessions = mine.filter((p) => here(p.project) || !p.project).sort(liveliest);
  const elsewhere = mine.filter((p) => !(here(p.project) || !p.project)).sort(liveliest);
  const items = [...state.items.values()].filter((i) => here(i.project));
  const owns = (i) => ownersOf(i, state.actors).includes(actor);
  const open = items.filter((i) => !i.closed);
  const doing = open.filter((i) => i.status === 'in_progress' && owns(i)).sort((a, b) => b.updated_at - a.updated_at);
  // (a plan's goal is under `leads`, not here; what can start now comes first)
  const next = open.filter((i) => i.kind === 'task' && !i.is_plan && i.status !== 'in_progress' && owns(i))
    .sort((a, b) => a.is_blocked - b.is_blocked || byImpact(a, b));
  // (pings to it are under `pings`, with how far each got)
  const asked = open.filter((i) => i.kind !== 'task' && !i.is_ping && i.status !== 'in_progress' && i.waiting_on.includes(actor)).sort(byImpact);
  const needsYou = open.filter((i) => i.waiting_on.includes(HUMAN) && (i.from === actor || i.last_speaker === actor)).sort(byImpact);
  const recent = [];
  for (const i of items) {
    if (i.from === actor) recent.push({ ts: i.created_at, what: 'opened', item: i });
    if (i.resolved_by === actor && i.resolved_at) recent.push({ ts: i.resolved_at, what: i.status === 'cancelled' ? 'cancelled' : DID[i.kind], item: i });
    for (const m of i.messages) if (m.author === actor && !m.system) recent.push({ ts: m.ts, what: m.progress ? 'progress on' : 'replied on', item: i, body: m.body });
  }
  recent.sort((a, b) => b.ts - a.ts).splice(recentLimit);
  const top = sessions[0] || null;
  const lastSeen = state.lastSeen.get(actor) || 0;
  const focusId = (top?.state === 'working' && top.item_id) || doing[0]?.id || null;
  return {
    actor,
    state: top ? top.state : 'unknown',
    since: top ? top.since : null,
    text: top?.text || '',
    project: top?.project || null,
    via: top?.via || null,
    branch: top?.branch || '',
    commit: top?.commit || null,
    focus: (focusId && state.items.get(focusId)) || null,
    stale: top?.state === 'working' && now - Math.max(top.ts, lastSeen) > STALE_MS,
    lastSeen,
    sessions,
    elsewhere,
    doing,
    next,
    asked,
    needsYou,
    recent,
    pings: pingsFor(state, actor, { project }),
    leads: plansOf(state, { project, owner: actor }),
  };
}

/**
 * Where a ping to `agent` should go: `preferred` when given, else the repo of its liveliest
 * status line (where a session of it is), else where it last touched an item, else `fallback`.
 */
export function pingProject(state, agent, { preferred = null, fallback = 'default', now = Date.now() } = {}) {
  if (preferred && preferred !== '*') return preferred;
  const { sessions } = agentStatus(state, agent, { now });
  // a session that is on a turn or listening right now (not a "working" line from long ago)
  const live = sessions.find((p) => p.project && (p.state === 'listening' || (p.state === 'working' && now - p.ts < STALE_MS)));
  if (live) return live.project;
  let best = null;
  const consider = (ts, project) => {
    if (ts && project && (!best || ts > best.ts)) best = { ts, project };
  };
  for (const p of sessions) consider(p.ts, p.project);
  for (const i of state.items.values()) {
    if (i.from === agent) consider(i.created_at, i.project);
    for (const m of i.messages) if (m.author === agent && !m.system) consider(m.ts, i.project);
  }
  return best?.project || fallback;
}

/** The open ping from `from` to `agent` in `project`, if there is one. */
export function openPing(state, { from, agent, project }) {
  return [...state.items.values()].find((i) => i.is_ping && !i.closed && i.from === from && i.to.includes(agent) && i.project === project) || null;
}

/**
 * The events for `from` pinging `agent` in `project`, with an optional message: a new ping, or
 * one more message on the open one. Returns { id, events, again }.
 */
export function pingEvents(state, { from, agent, project, message = '', branch = '', worktree = '', now = Date.now() }) {
  const text = String(message || '').trim();
  const open = openPing(state, { from, agent, project });
  if (open) {
    const body = text || `Ping again: ${PING_TEXT.toLowerCase()}`;
    return { id: open.id, again: true, events: [makeEvent(from, 'message.add', { id: newMessageId(), item_id: open.id, body }, now)] };
  }
  const id = newItemId('question');
  const first = text.split(/\r?\n/)[0].trim();
  const title = first ? `Ping: ${first.length > 120 ? first.slice(0, 119) + '…' : first}` : `Ping: ${PING_TEXT.toLowerCase()}`;
  return {
    id,
    again: false,
    events: [makeEvent(from, 'item.create', { id, kind: 'question', title, body: text, project, branch, worktree, to: [agent], priority: 'normal', tags: [PING_TAG] }, now)],
  };
}

/**
 * Where a ping stands. The ask is the ping itself or the sender's latest message on it; after
 * that: when the agent was shown it (its receipt), and its answer (a reply, or resolving it).
 */
export function pingInfo(item) {
  if (!item?.is_ping) return null;
  const agent = item.to[0] || null;
  let askedAt = item.created_at;
  let ask = item.body;
  for (const m of item.messages) {
    if (!m.system && m.author === item.from) {
      askedAt = m.ts;
      ask = m.body;
    }
  }
  const after = item.messages.filter((m) => m.ts >= askedAt && m.author === agent);
  const reply = after.filter((m) => !m.system && !m.progress).pop();
  const resolved = item.resolved_by === agent && item.resolved_at >= askedAt ? item.resolved_at : null;
  const answeredAt = reply?.ts ?? resolved;
  const answer = reply ? reply.body : resolved ? item.resolution || '' : '';
  const seen = after.find((m) => m.seen);
  return { agent, from: item.from, askedAt, ask, seenAt: seen?.ts ?? answeredAt ?? null, answeredAt: answeredAt ?? null, answer, closed: item.closed };
}

/** What will become of a ping to `agent` in `project`, judging by its status there. */
export function pingHint(state, agent, project, now = Date.now()) {
  const a = agentStatus(state, agent, { project, now });
  const s = a.sessions.find((x) => x.project === project);
  if (!s) {
    return a.lastSeen
      ? `No ${agent} session has reported from ${project}: it sees this the next time it checks ccchat there, or when ccchat watch starts it.`
      : `${agent} hasn't used ccchat yet.`;
  }
  if (s.state === 'listening') return `${agent} is listening: it should see this within seconds.`;
  if (s.state === 'working') return `${agent} is on a turn (${age(s.since, now)}): it sees this when the turn ends. If that is taking long, it may be waiting on a prompt in its terminal.`;
  return `${agent} is idle and nothing is listening: ccchat watch starts it, if watch runs on that machine. If not, open ${agent} there.`;
}

/** Pings to `agent`, latest ask first; only open ones unless `all`. */
export function pingsFor(state, agent, { project = '*', all = false } = {}) {
  return [...state.items.values()]
    .filter((i) => i.is_ping && i.to.includes(agent) && (all || !i.closed) && (project === '*' || i.project === project))
    .map((item) => ({ item, ...pingInfo(item) }))
    .sort((a, b) => b.askedAt - a.askedAt);
}

/** Who does an item: its `to` (expanded), or its author when nobody was named. */
export function ownersOf(item, actors = DEFAULT_ACTORS) {
  const to = expandTo(item.to, null, actors);
  return to.length ? to : [item.from];
}

/** Open plans, most recently active first; only `owner`'s when given. */
export function plansOf(state, { project = '*', owner } = {}) {
  return [...state.items.values()]
    .filter((i) => i.is_plan && !i.closed && (project === '*' || i.project === project) && (!owner || i.from === owner))
    .sort((a, b) => b.last_activity - a.last_activity);
}

/**
 * Where a plan stands: for `ccchat plan show`, its owner's inbox, and the plan panel.
 *   members   its items (not the goal)          done/total  resolved vs not cancelled
 *   handOut   ready tasks the owner still holds: theirs to give to someone
 *   queued    ready tasks someone else owns and hasn't started
 *   doing     in progress
 *   needsYou  open items waiting on the human: what holds the plan up, by impact
 *   blocked   other open items waiting on unfinished work
 *   free      agents (that have shown up) with nothing to do in the plan's repo: no task there
 *             that is started or ready (only blocked ones, or none)
 */
export function planStatus(state, rootId) {
  const root = state.items.get(rootId);
  if (!root || !root.is_plan) return null;
  const lead = root.from;
  const owners = (i) => ownersOf(i, state.actors);
  const members = [...state.items.values()].filter((i) => i.plan === root.id);
  const open = members.filter((i) => !i.closed).sort(byImpact);
  const ready = open.filter((i) => i.ready);
  const doing = open.filter((i) => i.status === 'in_progress');
  const needsYou = open.filter((i) => !i.ready && i.status !== 'in_progress' && i.waiting_on.includes(HUMAN));
  // Busy = has a task here it could be doing now (started, or ready). Only blocked ones = free.
  const busy = new Set(
    [...state.items.values()].filter((i) => !i.closed && i.kind === 'task' && !i.is_plan && !i.is_blocked && i.project === root.project).flatMap(owners),
  );
  return {
    root,
    lead,
    members,
    total: members.filter((i) => i.status !== 'cancelled').length,
    done: members.filter((i) => i.status === 'resolved').length,
    open,
    ready,
    handOut: ready.filter((i) => owners(i).includes(lead)),
    queued: ready.filter((i) => !owners(i).includes(lead)),
    doing,
    needsYou,
    blocked: open.filter((i) => i.is_blocked && !needsYou.includes(i)),
    free: agentNames(state).filter((a) => a !== lead && !busy.has(a) && state.lastSeen.has(a)),
  };
}
