// ccchat Cloudflare Worker.
//
// - Static web UI (Workers static assets, ../web) for your phone/desktop.
// - /api/* is authenticated, then forwarded to one Durable Object ("Room")
//   that stores the append-only event log + attachments in its built-in
//   SQLite storage and pushes live updates over hibernatable WebSockets.
//
// Auth (either is enough):
//   1. Cloudflare Access: every request reaching the Worker carries a signed
//      Cf-Access-Jwt-Assertion header (your browser login, or the CLI's
//      service token). We verify it against ACCESS_TEAM_DOMAIN + ACCESS_AUD.
//   2. Bearer token: Authorization: Bearer <API_TOKEN secret>. Handy for
//      `wrangler dev` and as a fallback.
// With neither configured, the API refuses everything.

import { DurableObject } from 'cloudflare:workers';
import { validateEvent, LIMITS, HUMAN, KINDS, parseMentions, expandTo } from '../../web/model.js';

// Durable Object SQLite values max out at 2 MB, so bigger attachments (screenshots) are stored
// as chunks in attachment_chunks and the attachments row keeps an empty content.
const CHUNK = 1_500_000;
import { authenticate } from './auth.js';

const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers } });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    if (url.pathname === '/api/health') return json({ ok: true });
    const auth = await authenticate(request, env);
    if (!auth.ok) return json({ error: auth.error }, 401);
    const headers = new Headers(request.headers);
    headers.set('x-ccchat-identity', auth.identity);
    const room = env.ROOM.get(env.ROOM.idFromName('main'));
    return room.fetch(new Request(request, { headers }));
  },
};

// ------------------------------------------------------------------ room

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS events (
      seq INTEGER PRIMARY KEY,
      id TEXT NOT NULL UNIQUE,
      ts INTEGER NOT NULL,
      actor TEXT NOT NULL,
      type TEXT NOT NULL,
      data TEXT NOT NULL,
      received_at INTEGER NOT NULL,
      identity TEXT
    )`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS attachments (
      id TEXT PRIMARY KEY,
      item_id TEXT NOT NULL,
      name TEXT NOT NULL,
      mime TEXT NOT NULL,
      size INTEGER NOT NULL,
      content BLOB NOT NULL,
      created_at INTEGER NOT NULL
    )`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS attachment_chunks (
      id TEXT NOT NULL, n INTEGER NOT NULL, content BLOB NOT NULL, PRIMARY KEY (id, n)
    )`);
    // Tiny index so notifications know who an item involves without replaying the log.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS items_idx (
      id TEXT PRIMARY KEY, kind TEXT, title TEXT, from_actor TEXT, to_json TEXT, priority TEXT
    )`);
    // Who spoke last and whom they mentioned, so an answer to "@codex …" can go back to the asker.
    for (const col of ['last_speaker TEXT', 'last_mentions_json TEXT', 'reply_to TEXT']) {
      try {
        this.sql.exec(`ALTER TABLE items_idx ADD COLUMN ${col}`);
      } catch {} // already there
    }
  }

  async fetch(request) {
    const url = new URL(request.url);
    const identity = request.headers.get('x-ccchat-identity') || 'unknown';
    const p = url.pathname;
    try {
      if (p === '/api/ws') {
        if (request.headers.get('upgrade') !== 'websocket') return json({ error: 'expected websocket' }, 426);
        const pair = new WebSocketPair();
        this.ctx.acceptWebSocket(pair[1]);
        return new Response(null, { status: 101, webSocket: pair[0] });
      }
      if (p === '/api/me') {
        const r = this.sql.exec('SELECT COUNT(*) AS n, COALESCE(MAX(seq), 0) AS last FROM events').one();
        return json({ identity, actor: HUMAN, mode: 'cloud', events: r.n, last_seq: r.last });
      }
      if (p === '/api/events' && request.method === 'GET') {
        const since = Number(url.searchParams.get('since') || 0);
        const limit = Math.min(5000, Math.max(1, Number(url.searchParams.get('limit') || 1000)));
        const rows = this.sql.exec('SELECT seq, id, ts, actor, type, data FROM events WHERE seq > ? ORDER BY seq LIMIT ?', since, limit).toArray();
        const events = rows.map((r) => ({ seq: r.seq, id: r.id, ts: r.ts, actor: r.actor, type: r.type, data: JSON.parse(r.data) }));
        return json({ events, last_seq: events.length ? events[events.length - 1].seq : since });
      }
      if (p === '/api/events' && request.method === 'POST') {
        const body = await request.json();
        const events = Array.isArray(body?.events) ? body.events : [];
        if (events.length > 1000) return json({ error: 'max 1000 events per request' }, 413);
        for (const e of events) {
          const err = validateEvent(e);
          if (err) return json({ error: `${e?.id}: ${err}` }, 400);
        }
        const fresh = [];
        const now = Date.now();
        for (const e of events) {
          const cur = this.sql.exec(
            'INSERT OR IGNORE INTO events (id, ts, actor, type, data, received_at, identity) VALUES (?, ?, ?, ?, ?, ?, ?)',
            e.id, e.ts, e.actor, e.type, JSON.stringify(e.data), now, identity,
          );
          if (cur.rowsWritten > 0) {
            fresh.push(e);
            this.index(e);
            if (e.type === 'agent.status') this.pruneStatus(e);
          }
        }
        const last = this.sql.exec('SELECT COALESCE(MAX(seq), 0) AS last FROM events').one().last;
        if (fresh.length) {
          this.broadcast({ type: 'events', last_seq: last });
          await this.notify(fresh);
        }
        return json({ inserted: fresh.length, last_seq: last });
      }
      const am = p.match(/^\/api\/attachments\/([A-Za-z0-9-]{1,40})$/);
      if (am && request.method === 'PUT') {
        const buf = await request.arrayBuffer();
        if (buf.byteLength > LIMITS.attachment) return json({ error: `attachment larger than ${LIMITS.attachment} bytes` }, 413);
        const q = url.searchParams;
        const chunked = buf.byteLength > CHUNK;
        this.ctx.storage.transactionSync(() => {
          this.sql.exec('DELETE FROM attachment_chunks WHERE id = ?', am[1]);
          this.sql.exec(
            'INSERT OR REPLACE INTO attachments (id, item_id, name, mime, size, content, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
            am[1], q.get('item_id') || '', (q.get('name') || am[1]).slice(0, 255), (q.get('mime') || 'application/octet-stream').slice(0, 100), buf.byteLength,
            chunked ? new ArrayBuffer(0) : buf, Date.now(),
          );
          if (chunked) {
            for (let n = 0, off = 0; off < buf.byteLength; n++, off += CHUNK) {
              this.sql.exec('INSERT INTO attachment_chunks (id, n, content) VALUES (?, ?, ?)', am[1], n, buf.slice(off, off + CHUNK));
            }
          }
        });
        return json({ ok: true });
      }
      if (am && request.method === 'GET') {
        const row = this.sql.exec('SELECT name, mime, size, content FROM attachments WHERE id = ?', am[1]).toArray()[0];
        if (!row) return json({ error: 'not found' }, 404);
        let content = row.content;
        if (row.size > 0 && content.byteLength === 0) {
          const out = new Uint8Array(row.size);
          let off = 0;
          for (const c of this.sql.exec('SELECT content FROM attachment_chunks WHERE id = ? ORDER BY n', am[1])) {
            out.set(new Uint8Array(c.content), off);
            off += c.content.byteLength;
          }
          content = out;
        }
        return new Response(content, {
          headers: {
            'content-type': row.mime,
            'content-disposition': `inline; filename*=UTF-8''${encodeURIComponent(row.name)}`,
            'x-content-type-options': 'nosniff',
            // never let an uploaded HTML/SVG run script on this origin
            'content-security-policy': "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox",
            'cache-control': 'private, max-age=31536000, immutable',
          },
        });
      }
      return json({ error: 'not found' }, 404);
    } catch (err) {
      return json({ error: err.message }, 500);
    }
  }

  // Only the newest status line per agent and repo means anything (see agent.status in
  // web/model.js), and phones download the whole log, so drop the ones a new line replaces.
  // Never the row just inserted: seq has no AUTOINCREMENT, so deleting the top row would let
  // its number be reused and clients that already passed it would miss the next event.
  pruneStatus(e) {
    const seq = this.sql.exec('SELECT seq FROM events WHERE id = ?', e.id).one().seq;
    this.sql.exec(
      "DELETE FROM events WHERE type = 'agent.status' AND actor = ? AND seq < ? AND ts <= ? AND IFNULL(json_extract(data, '$.project'), '') = ?",
      e.actor, seq, e.ts, e.data.project || '',
    );
  }

  index(e) {
    const d = e.data;
    if (e.type === 'item.create') {
      this.sql.exec('INSERT OR IGNORE INTO items_idx (id, kind, title, from_actor, to_json, priority, last_speaker) VALUES (?, ?, ?, ?, ?, ?, ?)',
        d.id, d.kind, d.title, e.actor, JSON.stringify(d.to || []), d.priority || 'normal', e.actor);
    } else if (e.type === 'message.add' && !d.system && !d.progress) {
      // same rule as web/model.js: answering a mention without mentioning anyone goes back to the asker
      // (progress lines don't take a turn)
      const it = this.sql.exec('SELECT last_speaker, last_mentions_json FROM items_idx WHERE id = ?', d.item_id).toArray()[0];
      if (!it) return;
      const mentions = parseMentions(d.body);
      const asked = expandTo(JSON.parse(it.last_mentions_json || '[]'), it.last_speaker);
      const replyTo = !mentions.length && asked.includes(e.actor) && it.last_speaker !== e.actor ? it.last_speaker : null;
      this.sql.exec('UPDATE items_idx SET last_speaker = ?, last_mentions_json = ?, reply_to = ? WHERE id = ?', e.actor, JSON.stringify(mentions), replyTo, d.item_id);
    } else if (e.type === 'item.update') {
      if (d.set.to) this.sql.exec('UPDATE items_idx SET to_json = ? WHERE id = ?', JSON.stringify(d.set.to), d.id);
      if (d.set.title) this.sql.exec('UPDATE items_idx SET title = ? WHERE id = ?', d.set.title, d.id);
      if (d.set.priority) this.sql.exec('UPDATE items_idx SET priority = ? WHERE id = ?', d.set.priority, d.id);
    }
  }

  broadcast(msg) {
    const s = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(s);
      } catch {}
    }
  }

  webSocketMessage(ws, message) {
    if (message === 'ping') ws.send('pong');
  }

  webSocketClose(ws, code) {
    try {
      ws.close(code, 'bye');
    } catch {}
  }

  // Push notification to your phone via ntfy (https://ntfy.sh or self-hosted)
  // when an agent needs you. Set NOTIFY_URL (e.g. https://ntfy.sh/<long-random-topic>).
  async notify(events) {
    if (!this.env.NOTIFY_URL) return;
    const out = [];
    for (const e of events) {
      if (e.actor === HUMAN || e.type === 'agent.status') continue; // status lines never buzz the phone
      const d = e.data;
      // bookkeeping you can see in the thread but needn't be buzzed for ("codex has seen this")
      if (e.type === 'message.add' && d.system && d.quiet) continue;
      // progress lines ("ported 3 of 5") show on the item; they buzz nobody
      if (e.type === 'message.add' && d.progress) continue;
      const itemId = d.item_id || d.id;
      const it = this.sql.exec('SELECT * FROM items_idx WHERE id = ?', itemId).toArray()[0];
      if (!it) continue;
      const to = JSON.parse(it.to_json || '[]');
      const forMe = to.includes(HUMAN) || to.includes('all');
      const mine = it.from_actor === HUMAN;
      // "@codex …" between agents isn't for you; "@me …" is, on any item.
      const mentions = e.type === 'message.add' && !d.system ? parseMentions(d.body) : [];
      const mentionsMe = mentions.length > 0 && expandTo(mentions).includes(HUMAN);
      // codex answering claude's "@codex …" is between them; codex answering your "@codex …" is for you
      const answersMe = it.reply_to === HUMAN;
      const answersAgent = !!it.reply_to && !answersMe;
      let title, message;
      if (e.type === 'item.create' && forMe) {
        title = `${e.actor}: ${KINDS[d.kind]?.label || d.kind} ${d.id}`;
        message = d.title + (d.body ? `\n\n${d.body.slice(0, 300)}` : '') + (d.options?.length ? `\n\nOptions: ${d.options.join(' / ')}` : '');
      } else if (e.type === 'message.add' && d.system && (forMe || mine)) {
        title = `${itemId}: ${(d.body || '').slice(0, 80)}`;
        message = it.title;
      } else if (e.type === 'message.add' && (mentions.length ? mentionsMe : answersMe || (!answersAgent && (forMe || mine)))) {
        title = `${e.actor} ${mentionsMe ? 'mentioned you' : 'replied'} on ${itemId}`;
        message = `${it.title}\n\n${(d.body || '').slice(0, 300)}`;
      } else if (e.type === 'item.update' && mine && d.set.status && ['resolved', 'cancelled'].includes(d.set.status)) {
        title = `${e.actor} ${d.set.status} ${itemId}`;
        message = `${it.title}${d.set.resolution ? `\n\n${String(d.set.resolution).slice(0, 300)}` : ''}`;
      } else continue;
      out.push({ title, message, itemId, priority: it.priority });
    }
    if (!out.length) return;
    const u = new URL(this.env.NOTIFY_URL);
    const topic = u.pathname.replace(/^\/+/, '');
    const send = (n) =>
      fetch(u.origin, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(this.env.NOTIFY_TOKEN ? { authorization: `Bearer ${this.env.NOTIFY_TOKEN}` } : {}) },
        body: JSON.stringify({
          topic,
          title: n.title,
          message: n.message,
          priority: { urgent: 5, high: 4, normal: 3, low: 2 }[n.priority] || 3,
          tags: ['speech_balloon'],
          ...(this.env.PUBLIC_URL ? { click: `${this.env.PUBLIC_URL.replace(/\/+$/, '')}/#/item/${n.itemId}` } : {}),
        }),
      });
    // collapse bursts into one notification
    const batch = out.length > 3 ? [{ title: `${out.length} updates from your agents`, message: out.map((n) => n.title).join('\n'), itemId: out[0].itemId, priority: 'normal' }] : out;
    await Promise.race([Promise.allSettled(batch.map(send)), new Promise((r) => setTimeout(r, 3000))]);
  }
}
