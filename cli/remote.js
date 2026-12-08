// Config + sync with the Cloudflare Worker.
//
// Protocol (same API is served by `ccchat serve` locally and by the Worker):
//   GET  /api/events?since=<seq>&limit=<n>  -> { events: [...{seq}], last_seq }
//   POST /api/events  { events: [...] }     -> { inserted, last_seq }
//   PUT  /api/attachments/:id?item_id&name&mime  (raw body)
//   GET  /api/attachments/:id               -> raw body
//   GET  /api/ws                            -> websocket; server sends {type:"events", last_seq}

import fs from 'node:fs';
import path from 'node:path';
import { homeDir } from './store.js';

export const CONFIG_KEYS = {
  remote: 'Base URL of your deployed Worker, e.g. https://ccchat.you.workers.dev',
  accessClientId: 'Cloudflare Access service token Client ID (sent as CF-Access-Client-Id)',
  accessClientSecret: 'Cloudflare Access service token Client Secret (sent as CF-Access-Client-Secret)',
  token: 'Optional bearer token matching the Worker secret API_TOKEN (for wrangler dev / no Access)',
  autoSync: 'true|false: sync automatically on every command (default true when remote is set)',
  project: 'Override the project name (default: git repo folder name)',
};

const ENV = {
  remote: 'CCCHAT_REMOTE',
  accessClientId: 'CCCHAT_ACCESS_CLIENT_ID',
  accessClientSecret: 'CCCHAT_ACCESS_CLIENT_SECRET',
  token: 'CCCHAT_TOKEN',
  autoSync: 'CCCHAT_AUTOSYNC',
  project: 'CCCHAT_PROJECT',
};

export function configPath() {
  return path.join(homeDir(), 'config.json');
}

export function readConfigFile() {
  try {
    return JSON.parse(fs.readFileSync(configPath(), 'utf8'));
  } catch {
    return {};
  }
}

export function loadConfig() {
  const cfg = readConfigFile();
  for (const [k, env] of Object.entries(ENV)) if (process.env[env]) cfg[k] = process.env[env];
  if (cfg.remote) cfg.remote = cfg.remote.replace(/\/+$/, '');
  cfg.autoSync = cfg.autoSync === undefined ? !!cfg.remote : String(cfg.autoSync) !== 'false';
  return cfg;
}

export function writeConfig(cfg) {
  fs.mkdirSync(homeDir(), { recursive: true });
  fs.writeFileSync(configPath(), JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
  try {
    fs.chmodSync(configPath(), 0o600);
  } catch {}
}

function headers(cfg, extra = {}) {
  const h = { ...extra };
  if (cfg.accessClientId) {
    h['CF-Access-Client-Id'] = cfg.accessClientId;
    h['CF-Access-Client-Secret'] = cfg.accessClientSecret || '';
  }
  if (cfg.token) h['Authorization'] = `Bearer ${cfg.token}`;
  return h;
}

async function call(cfg, method, p, { body, json, timeoutMs = 8000, raw = false } = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(cfg.remote + p, {
      method,
      headers: headers(cfg, json !== undefined ? { 'content-type': 'application/json' } : {}),
      body: json !== undefined ? JSON.stringify(json) : body,
      redirect: 'manual',
      signal: ctrl.signal,
    });
  } catch (err) {
    throw new Error(`cannot reach ${cfg.remote}: ${err.name === 'AbortError' ? 'timed out' : err.cause?.message || err.message}`);
  } finally {
    clearTimeout(t);
  }
  if (res.status >= 300 && res.status < 400) {
    throw new Error(
      `${cfg.remote} redirected to a login page (HTTP ${res.status}). Cloudflare Access did not accept this machine: ` +
        'check accessClientId/accessClientSecret and that the Access application has a Service Auth policy for that token.',
    );
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`${method} ${p} -> HTTP ${res.status} ${text.slice(0, 300)}`);
  }
  return raw ? res : res.json();
}

/** Push local events/attachments, then pull remote events. */
export async function sync(store, cfg, { timeoutMs = 8000 } = {}) {
  if (!cfg.remote) return { skipped: true };
  let pushedEvents = 0;
  let pushedFiles = 0;
  for (const a of store.unpushedAttachments()) {
    const q = new URLSearchParams({ item_id: a.item_id, name: a.name, mime: a.mime });
    await call(cfg, 'PUT', `/api/attachments/${encodeURIComponent(a.id)}?${q}`, { body: a.content, timeoutMs: Math.max(timeoutMs, 30000) });
    store.markAttachmentPushed(a.id);
    pushedFiles++;
  }
  for (;;) {
    const batch = store.unpushedEvents(500);
    if (!batch.length) break;
    await call(cfg, 'POST', '/api/events', {
      json: { events: batch.map(({ id, ts, actor, type, data }) => ({ id, ts, actor, type, data })) },
      timeoutMs,
    });
    store.markPushed(batch.map((e) => e.id));
    pushedEvents += batch.length;
  }
  let cursor = Number(store.getMeta('remote_cursor', 0));
  let pulled = 0;
  for (;;) {
    const r = await call(cfg, 'GET', `/api/events?since=${cursor}&limit=1000`, { timeoutMs });
    if (r.events.length) pulled += store.insertEvents(r.events, { pushed: true });
    if (r.last_seq > cursor) {
      cursor = r.last_seq;
      store.setMeta('remote_cursor', cursor);
    }
    if (r.events.length < 1000) break;
  }
  store.setMeta('last_sync', Date.now());
  return { pushedEvents, pushedFiles, pulled };
}

export async function fetchAttachment(store, cfg, id) {
  const res = await call(cfg, 'GET', `/api/attachments/${encodeURIComponent(id)}`, { raw: true, timeoutMs: 30000 });
  return Buffer.from(await res.arrayBuffer());
}

export async function remoteHealth(cfg) {
  return call(cfg, 'GET', '/api/me');
}
