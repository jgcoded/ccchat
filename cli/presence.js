// Which agent sessions are open on this machine, and who holds which lock.
//
// Plain files under ~/.ccchat/sessions, so any process (a stop hook, `ccchat watch`,
// a second watch by mistake) can see them without touching the database.
//
//   <agent>@<project>@<session>.json   written by the hooks (`ccchat hook stop|prompt|end`)
//       state "waiting": Claude's background listener (`hook stop --listen`) is waiting for
//                        activity. Alive while its pid runs and its heartbeat is fresh.
//       state "working": the agent is on a turn: you prompted it, or a hook handed it work.
//                        Counts as open until the heartbeat is busyMs old.
//   <agent>@<project>@heartbeat-<folder>.json   written by `ccchat heartbeat`
//       state "open":    a session without hooks (an app) checks ccchat on a timer.
//                        Counts as open (listening) for its ttl seconds.
//   dispatch@<agent>@<project>.lock    held by `ccchat watch` while a headless run it
//                                       started for that agent + repo is going.
//   watch.lock                          one `ccchat watch` per machine.

import fs from 'node:fs';
import path from 'node:path';
import { homeDir } from './store.js';

export const sessionsDir = () => path.join(homeDir(), 'sessions');
export const slug = (s) => String(s || 'none').replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80);

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM'; // exists, owned by someone else
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

// ------------------------------------------------------------------ session presence

export function presenceFile(agent, project, sessionKey) {
  return path.join(sessionsDir(), `${slug(agent)}@${slug(project)}@${slug(sessionKey)}.json`);
}

export function writePresence(file, data) {
  writeJsonAtomic(file, { ...data, pid: data.pid ?? process.pid, heartbeat: data.heartbeat ?? Date.now() });
}

/** Remove a presence file, but only if it is still ours (another hook may have taken it over). */
export function clearPresence(file, pid = process.pid) {
  const cur = readJson(file);
  if (cur && cur.pid !== pid) return false;
  try {
    fs.unlinkSync(file);
  } catch {}
  return true;
}

/** One presence file's record, or null. */
export const readPresence = (file) => readJson(file);

export function listPresence({ agent, project } = {}) {
  let names = [];
  try {
    names = fs.readdirSync(sessionsDir());
  } catch {
    return [];
  }
  return names
    .filter((n) => n.endsWith('.json'))
    .map((n) => ({ file: path.join(sessionsDir(), n), ...readJson(path.join(sessionsDir(), n)) }))
    .filter((p) => p.agent && (!agent || p.agent === agent) && (!project || p.project === project));
}

/**
 * Is a session of `agent` open in `project`? Returns the presence record that says so, or null.
 * - a live "waiting" hook (pid running, heartbeat fresh): it will deliver the activity itself;
 * - a "working" session, for busyMs after the hook handed it work;
 * - a "waiting" hook that died without timing out (Esc, closed terminal): we can't tell which,
 *   so the session counts as open for busyMs too. A hook that times out removes its file.
 */
export function openSession(agent, project, { now = Date.now(), busyMs = 20 * 60_000, staleMs = 90_000, alive = pidAlive } = {}) {
  for (const p of listPresence({ agent, project })) {
    const age = now - Number(p.heartbeat || 0);
    if (p.state === 'open') {
      if (age < (Number(p.ttl) || 600) * 1000) return { ...p, why: 'listening (its heartbeat)' };
      continue;
    }
    if (p.state === 'waiting' && age < staleMs && alive(p.pid)) return { ...p, why: 'listening' };
    if (age < busyMs) return { ...p, why: p.state === 'working' ? 'working' : 'interrupted' };
  }
  return null;
}

/** Delete presence files nobody has touched for a day. */
export function prunePresence({ now = Date.now(), maxAgeMs = 24 * 3600_000 } = {}) {
  for (const p of listPresence()) {
    if (now - Number(p.heartbeat || 0) > maxAgeMs) {
      try {
        fs.unlinkSync(p.file);
      } catch {}
    }
  }
}

// ------------------------------------------------------------------ exclusive locks

export const dispatchLockFile = (agent, project) => path.join(sessionsDir(), `dispatch@${slug(agent)}@${slug(project)}.lock`);
export const watchLockFile = () => path.join(sessionsDir(), 'watch.lock');

/**
 * Create `file` exclusively. If it exists but its holder is gone (dead pid, or older than
 * staleMs when given), take it over. Returns the lock record, or null if someone holds it.
 */
export function acquireLock(file, data = {}, { staleMs = 0, alive = pidAlive, now = Date.now() } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const rec = { ...data, pid: data.pid ?? process.pid, at: now };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(file, JSON.stringify(rec), { flag: 'wx' });
      return rec;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
    const cur = readJson(file);
    const stale = !cur || !alive(cur.pid) || (staleMs && now - Number(cur.at || 0) > staleMs);
    if (!stale) return null;
    try {
      fs.unlinkSync(file);
    } catch {}
  }
  return null;
}

export function updateLock(file, patch) {
  const cur = readJson(file);
  if (cur) writeJsonAtomic(file, { ...cur, ...patch });
}

export function readLock(file) {
  return readJson(file);
}

export function releaseLock(file, pid = process.pid) {
  const cur = readJson(file);
  if (cur && cur.pid !== pid) return false;
  try {
    fs.unlinkSync(file);
  } catch {}
  return true;
}
