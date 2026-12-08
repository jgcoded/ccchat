// `ccchat serve`: the same web UI and API as the Cloudflare Worker, backed by
// the local SQLite database. Doubles as a sync daemon when a remote is set.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateEvent, LIMITS } from '../web/model.js';
import { sync, fetchAttachment } from './remote.js';

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'web');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json', '.json': 'application/json', '.png': 'image/png' };

function send(res, status, body, type = 'application/json') {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
}

async function readBody(req, max) {
  const chunks = [];
  let n = 0;
  for await (const c of req) {
    n += c.length;
    if (n > max) throw Object.assign(new Error('body too large'), { status: 413 });
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

export async function serve(ctx, { port, host }) {
  const { store, cfg } = ctx;
  let syncing = false;
  let lastSyncError = null;
  const doSync = async () => {
    if (!cfg.remote || syncing) return;
    syncing = true;
    try {
      await sync(store, cfg, { timeoutMs: 10000 });
      store._state = null;
      lastSyncError = null;
    } catch (err) {
      if (lastSyncError !== err.message) console.error(`sync: ${err.message}`);
      lastSyncError = err.message;
    } finally {
      syncing = false;
    }
  };

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://${req.headers.host}`);
      const p = url.pathname;
      if (p === '/api/me') {
        return send(res, 200, { identity: 'me', actor: 'me', mode: 'local', remote: cfg.remote || null, sync_error: lastSyncError, events: store.maxRowid() });
      }
      if (p === '/api/events' && req.method === 'GET') {
        const since = Number(url.searchParams.get('since') || 0);
        const limit = Math.min(5000, Number(url.searchParams.get('limit') || 1000));
        const events = store.eventsSince(since, limit).map(({ _rowid, ...e }) => e);
        return send(res, 200, { events, last_seq: events.length ? events[events.length - 1].seq : since });
      }
      if (p === '/api/events' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req, 5_000_000)).toString('utf8'));
        const events = (body.events || []).map(({ seq, ...e }) => e);
        for (const e of events) {
          const err = validateEvent(e);
          if (err) return send(res, 400, { error: `${e?.id}: ${err}` });
        }
        const inserted = store.insertEvents(events);
        doSync();
        return send(res, 200, { inserted, last_seq: store.maxRowid() });
      }
      const am = p.match(/^\/api\/attachments\/([A-Za-z0-9-]+)$/);
      if (am && req.method === 'PUT') {
        const content = await readBody(req, LIMITS.attachment);
        const q = url.searchParams;
        store.putAttachment({ id: am[1], item_id: q.get('item_id') || '', name: q.get('name') || am[1], mime: q.get('mime') || 'application/octet-stream', size: content.length, content });
        return send(res, 200, { ok: true });
      }
      if (am && req.method === 'GET') {
        let row = store.getAttachment(am[1]);
        if (!row?.content && cfg.remote) {
          const meta = store.state().attachments.get(am[1]);
          if (meta) {
            const content = await fetchAttachment(store, cfg, am[1]);
            store.putAttachment({ ...meta, content }, { pushed: true });
            row = store.getAttachment(am[1]);
          }
        }
        if (!row?.content) return send(res, 404, { error: 'not found' });
        res.writeHead(200, { 'content-type': row.mime, 'content-disposition': `inline; filename="${encodeURIComponent(row.name)}"`, 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox" });
        return res.end(row.content);
      }
      if (p.startsWith('/api/')) return send(res, 404, { error: 'not found' });
      // static
      const rel = p === '/' ? 'index.html' : decodeURIComponent(p).replace(/^\/+/, '');
      const file = path.resolve(WEB, rel);
      if (!file.startsWith(WEB + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return send(res, 404, 'not found', 'text/plain');
      return send(res, 200, fs.readFileSync(file), TYPES[path.extname(file)] || 'application/octet-stream');
    } catch (err) {
      return send(res, err.status || 500, { error: err.message });
    }
  });

  await new Promise((resolve, reject) => server.listen(port, host, resolve).on('error', reject));
  console.log(`ccchat web UI: http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`);
  if (cfg.remote) {
    console.log(`syncing with ${cfg.remote} every 5s`);
    doSync();
    setInterval(doSync, 5000);
  } else console.log('local-only mode (no remote configured)');
}
