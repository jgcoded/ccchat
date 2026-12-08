// Local SQLite store (node:sqlite, no native deps). One database per machine,
// shared by every agent, so agents on this computer see each other instantly
// even when offline. Sync to the Cloudflare Worker is layered on top.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildState, validateEvent, EVENT_TYPES } from '../web/model.js';

let DatabaseSync;
async function loadSqlite() {
  if (DatabaseSync) return;
  // node:sqlite prints an ExperimentalWarning on first import; it's noise for a CLI.
  const orig = process.emitWarning;
  process.emitWarning = (w, ...rest) => {
    const msg = typeof w === 'string' ? w : w?.message;
    if (msg && msg.includes('SQLite')) return;
    return orig.call(process, w, ...rest);
  };
  try {
    ({ DatabaseSync } = await import('node:sqlite'));
  } catch {
    throw new Error('ccchat needs Node.js 22.13+ (for the built-in node:sqlite module). You have ' + process.version);
  } finally {
    process.emitWarning = orig;
  }
}

export function homeDir() {
  return process.env.CCCHAT_HOME || path.join(os.homedir(), '.ccchat');
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
  rowid INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  ts INTEGER NOT NULL,
  actor TEXT NOT NULL,
  type TEXT NOT NULL,
  data TEXT NOT NULL,
  pushed INTEGER NOT NULL DEFAULT 0,
  remote_seq INTEGER
);
CREATE INDEX IF NOT EXISTS events_pushed ON events(pushed) WHERE pushed = 0;
CREATE TABLE IF NOT EXISTS attachments (
  id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL,
  name TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  content BLOB,
  pushed INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS cursors (actor TEXT PRIMARY KEY, rowid INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
-- Local only, never synced: where each project lives on this machine, per agent.
-- Written whenever an agent runs ccchat inside a git repo; read by \`ccchat watch\`.
CREATE TABLE IF NOT EXISTS repos (
  project TEXT NOT NULL,
  actor TEXT NOT NULL,
  path TEXT NOT NULL,
  session_id TEXT,
  last_seen INTEGER NOT NULL,
  dispatched INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (project, actor, path)
);
`;

export class Store {
  static async open(dir = homeDir()) {
    await loadSqlite();
    fs.mkdirSync(dir, { recursive: true });
    const db = new DatabaseSync(path.join(dir, 'ccchat.db'));
    db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 10000; PRAGMA synchronous = NORMAL;');
    db.exec(SCHEMA);
    return new Store(db, dir);
  }

  constructor(db, dir) {
    this.db = db;
    this.dir = dir;
    this._state = null;
  }

  close() {
    this.db.close();
  }

  // ---- events

  /**
   * Insert events (local or pulled). Returns number actually inserted.
   * Pulled events of a type this version doesn't know (a newer ccchat wrote them) are kept
   * as they are and ignored when building the state, rather than failing the whole sync.
   */
  insertEvents(events, { pushed = false } = {}) {
    const stmt = this.db.prepare(
      'INSERT OR IGNORE INTO events (id, ts, actor, type, data, pushed, remote_seq) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    // Only the newest status line per agent and repo matters (see agent.status in model.js),
    // so drop the ones it replaces. Never the row just inserted: rowids only ever grow.
    const prune = this.db.prepare(
      "DELETE FROM events WHERE type = 'agent.status' AND actor = ? AND rowid < ? AND ts <= ? AND IFNULL(json_extract(data, '$.project'), '') = ?",
    );
    let n = 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const e of events) {
        const err = validateEvent(e);
        if (err && !(pushed && !EVENT_TYPES.includes(e?.type) && e?.id && Number.isFinite(e?.ts))) throw new Error(`invalid event ${e?.id}: ${err}`);
        const r = stmt.run(e.id, e.ts, e.actor, e.type, JSON.stringify(e.data), pushed ? 1 : 0, e.seq ?? null);
        n += Number(r.changes);
        if (r.changes && e.type === 'agent.status') prune.run(e.actor, r.lastInsertRowid, e.ts, e.data.project || '');
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    if (n) this._state = null;
    return n;
  }

  allEvents() {
    return this.db
      .prepare('SELECT rowid, id, ts, actor, type, data FROM events ORDER BY rowid')
      .all()
      .map(rowToEvent);
  }

  eventsSince(rowid, limit = 1000) {
    return this.db
      .prepare('SELECT rowid, id, ts, actor, type, data FROM events WHERE rowid > ? ORDER BY rowid LIMIT ?')
      .all(rowid, limit)
      .map(rowToEvent);
  }

  maxRowid() {
    return Number(this.db.prepare('SELECT COALESCE(MAX(rowid), 0) AS m FROM events').get().m);
  }

  unpushedEvents(limit = 500) {
    return this.db
      .prepare('SELECT rowid, id, ts, actor, type, data FROM events WHERE pushed = 0 ORDER BY rowid LIMIT ?')
      .all(limit)
      .map(rowToEvent);
  }

  markPushed(ids) {
    const stmt = this.db.prepare('UPDATE events SET pushed = 1 WHERE id = ?');
    this.db.exec('BEGIN');
    for (const id of ids) stmt.run(id);
    this.db.exec('COMMIT');
  }

  state() {
    if (!this._state) this._state = buildState(this.allEvents());
    return this._state;
  }

  // ---- attachments

  putAttachment({ id, item_id, name, mime, size, content }, { pushed = false } = {}) {
    this.db
      .prepare(
        'INSERT INTO attachments (id, item_id, name, mime, size, content, pushed) VALUES (?, ?, ?, ?, ?, ?, ?) ' +
          'ON CONFLICT(id) DO UPDATE SET content = COALESCE(excluded.content, content)',
      )
      .run(id, item_id, name, mime, size, content ?? null, pushed ? 1 : 0);
  }

  getAttachment(id) {
    const r = this.db.prepare('SELECT * FROM attachments WHERE id = ?').get(id);
    if (!r) return null;
    return { ...r, content: r.content ? Buffer.from(r.content) : null };
  }

  unpushedAttachments() {
    return this.db.prepare('SELECT * FROM attachments WHERE pushed = 0 AND content IS NOT NULL').all();
  }

  markAttachmentPushed(id) {
    this.db.prepare('UPDATE attachments SET pushed = 1 WHERE id = ?').run(id);
  }

  // ---- read cursors (local only; per actor, optionally per project)
  //
  // An agent often has sessions open in several repos at once. Reading the inbox in
  // one repo must not mark another repo's activity as read, so each (actor, project)
  // has its own cursor. The plain per-actor cursor still exists: `--all-projects`
  // advances it, and it counts for every project.

  getCursor(actor, project) {
    const get = (k) => Number(this.db.prepare('SELECT rowid FROM cursors WHERE actor = ?').get(k)?.rowid ?? 0);
    const all = get(actor);
    return project && project !== '*' ? Math.max(all, get(cursorKey(actor, project))) : all;
  }

  setCursor(actor, rowid, project) {
    this.db
      .prepare('INSERT INTO cursors (actor, rowid) VALUES (?, ?) ON CONFLICT(actor) DO UPDATE SET rowid = MAX(rowid, excluded.rowid)')
      .run(project && project !== '*' ? cursorKey(actor, project) : actor, rowid);
  }

  // ---- repos (local only): project -> path on this machine

  touchRepo({ project, actor, path: p, sessionId = null, dispatched = false, ts = Date.now() }) {
    this.db
      .prepare(
        'INSERT INTO repos (project, actor, path, session_id, last_seen, dispatched) VALUES (?, ?, ?, ?, ?, ?) ' +
          'ON CONFLICT(project, actor, path) DO UPDATE SET last_seen = excluded.last_seen, ' +
          'session_id = COALESCE(excluded.session_id, session_id), dispatched = excluded.dispatched',
      )
      .run(project, actor, p, sessionId, ts, dispatched ? 1 : 0);
  }

  /** Known checkouts of a project, newest first; this actor's own first. */
  reposFor(project, actor) {
    return this.db
      .prepare('SELECT * FROM repos WHERE project = ? ORDER BY (actor = ?) DESC, last_seen DESC')
      .all(project, actor || '')
      .map((r) => ({ ...r, last_seen: Number(r.last_seen), dispatched: !!r.dispatched }));
  }

  allRepos() {
    return this.db.prepare('SELECT * FROM repos ORDER BY last_seen DESC').all().map((r) => ({ ...r, last_seen: Number(r.last_seen), dispatched: !!r.dispatched }));
  }

  // ---- meta

  getMeta(key, dflt = null) {
    const r = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
    return r ? r.value : dflt;
  }

  setMeta(key, value) {
    this.db
      .prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, String(value));
  }
}

// Actor names match /^[a-z0-9][a-z0-9_.-]*$/, so "|" can't collide with a plain actor key.
const cursorKey = (actor, project) => `${actor}|${project}`;

function rowToEvent(r) {
  return { id: r.id, ts: Number(r.ts), actor: r.actor, type: r.type, data: JSON.parse(r.data), _rowid: Number(r.rowid), seq: Number(r.rowid) };
}
