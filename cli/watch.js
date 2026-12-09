// `ccchat watch`: wake an agent that has NO session open in a repo when work lands for it.
//
// Open sessions are the stop hook's job (`ccchat hook stop`). This long-running process covers
// the rest: it follows the Worker's WebSocket (polling as a fallback), and when an agent has
// new activity in a repo where none of its sessions is open, it starts the agent headless in
// that repo from a per-agent argv template. No shell is involved anywhere: the template is an
// argv array, placeholders fill whole arguments, and the prompt carries only item ids and the
// project name, never message text (which comes from a phone and from other agents).

import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { makeEvent, newMessageId, normalizeId, pingInfo } from '../web/model.js';
import { homeDir } from './store.js';
import { sync, subscribe } from './remote.js';
import { relevantEvents, maxRowidOf } from './activity.js';
import {
  openSession, prunePresence, acquireLock, updateLock, releaseLock, readLock, dispatchLockFile, watchLockFile, slug, pidAlive,
} from './presence.js';

// Default argv templates. Placeholders: {prompt} {session} {agent} {project} {path} {items} {ccchat_home}.
// "resume" is used when a session id for that agent + repo is known (the stop hook records it),
// "new" otherwise. Flags checked against each CLI's --help (claude 2.1, codex-cli 0.174, copilot 1.0).
// Headless runs can't ask for approval, so each template says up front what the run may do:
// edit files in the repo, use ccchat (which writes ~/.ccchat and talks to your Worker), never push.
// Override per agent: ccchat config set watchCommands.codex '{"resume":[...],"new":[...]}'
const CLAUDE_PERMS = ['--permission-mode', 'acceptEdits', '--allowedTools', 'Bash(ccchat:*)'];
const CODEX_PERMS = [
  '-c', 'sandbox_mode="workspace-write"',
  '-c', 'sandbox_workspace_write.network_access=true',
  '-c', 'sandbox_workspace_write.writable_roots=["{ccchat_home}"]',
  '-c', 'approval_policy="never"',
];
const COPILOT_PERMS = ['--allow-all-tools', '--deny-tool=shell(git push)', '--add-dir={ccchat_home}', '--no-ask-user'];
export const DEFAULT_TEMPLATES = {
  claude: {
    resume: ['claude', '-p', '{prompt}', '--resume', '{session}', ...CLAUDE_PERMS],
    new: ['claude', '-p', '{prompt}', ...CLAUDE_PERMS],
  },
  codex: {
    resume: ['codex', 'exec', 'resume', '{session}', '{prompt}', ...CODEX_PERMS],
    new: ['codex', 'exec', '{prompt}', ...CODEX_PERMS],
  },
  copilot: {
    resume: ['copilot', '-p', '{prompt}', '--resume={session}', ...COPILOT_PERMS],
    new: ['copilot', '-p', '{prompt}', ...COPILOT_PERMS],
  },
};

const isArgv = (v) => Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'string') && v[0].trim() !== '';

/** Accept ["cmd", ...] or {resume?: [...], new?: [...]}; return {resume, new} or throw. */
export function normalizeTemplate(t) {
  if (isArgv(t)) return t.includes('{session}') ? { resume: t, new: null } : { resume: null, new: t };
  if (t && typeof t === 'object' && !Array.isArray(t)) {
    const out = { resume: t.resume ?? null, new: t.new ?? null };
    for (const k of ['resume', 'new']) if (out[k] !== null && !isArgv(out[k])) throw new Error(`watchCommands: "${k}" must be a non-empty array of strings`);
    if (!out.resume && !out.new) throw new Error('watchCommands: give "resume" and/or "new"');
    return out;
  }
  throw new Error('watchCommands: a template is an argv array of strings, or {"resume":[...],"new":[...]}');
}

export function templateFor(agent, cfg = {}) {
  const custom = cfg.watchCommands?.[agent];
  if (custom) return normalizeTemplate(custom);
  if (DEFAULT_TEMPLATES[agent]) return DEFAULT_TEMPLATES[agent];
  throw new Error(`no command template for "${agent}"; set one with: ccchat config set watchCommands.${agent} '["cmd","{prompt}"]'`);
}

/**
 * Fill a template. Each element stays one argv element whatever the values contain, and the
 * result never passes through a shell. Picks "resume" when a session id is known.
 */
export function buildArgv(template, vars) {
  const useResume = !!(vars.session && template.resume);
  const argv = useResume ? template.resume : template.new;
  if (!argv) throw new Error('the template needs a session id ({session}) and none is known for this repo yet');
  const filled = argv.map((a) => a.replace(/\{(prompt|session|agent|project|path|items|ccchat_home)\}/g, (_, k) => String(vars[k] ?? '')));
  return { argv: filled, mode: useResume ? 'resume' : 'new' };
}

/** Project names come from git remotes; keep them to plain characters inside the prompt. */
const safe = (s) => String(s).replace(/[^\w./@:-]+/g, '_').slice(0, 120);

const cleanIds = (list) => list.map((i) => normalizeId(i).replace(/[^A-Z0-9-]/g, '')).filter(Boolean).slice(0, 10);

export function wakePrompt(agent, project, itemIds, pingIds = []) {
  const ids = cleanIds(itemIds);
  const pings = cleanIds(pingIds);
  return (
    `ccchat watch: there is new ccchat activity for you (${agent}) in ${safe(project)}` +
    (ids.length ? ` on ${ids.join(', ')}` : '') +
    `, and no ${agent} session was open in this repo, so this run was started to handle it. ` +
    (pings.length ? `${pings.join(', ')} ${pings.length > 1 ? 'are check-ins' : 'is a check-in'} (a ping): answer it first with where your work stands. ` : '') +
    `Run \`ccchat inbox --as ${agent}\`, act on what it shows (reply, resolve, or do the work; ask the human through ccchat if you need a decision), then end your turn.`
  );
}

// Agent CLIs that also come as a Microsoft Store app. The app puts nothing on PATH and lives in
// a folder named after its version, so a full path to it breaks on every update.
export const STORE_APPS = {
  codex: { package: 'OpenAI.Codex', exe: 'app\\resources\\codex.exe', name: 'the Codex app from the Microsoft Store' },
};

/**
 * The executable of `cmd`'s Store app, if it is installed: Windows says where the package is
 * installed now (the WindowsApps folder itself can't be listed). Null otherwise. The PowerShell
 * command is fixed; nothing from outside goes into it.
 */
export function findStoreApp(cmd, { platform = process.platform, exists = fs.existsSync, run = runPowerShell } = {}) {
  const app = STORE_APPS[String(cmd).toLowerCase()];
  if (platform !== 'win32' || !app) return null;
  let dir;
  try {
    dir = String(run(`(Get-AppxPackage -Name '${app.package}' | Sort-Object Version -Descending | Select-Object -First 1).InstallLocation`) || '').trim();
  } catch {
    return null;
  }
  if (!dir) return null;
  const exe = path.win32.join(dir, app.exe);
  return exists(exe) ? exe : null;
}

function runPowerShell(command) {
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
    encoding: 'utf8', timeout: 20_000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
  });
}

/** The Store app a full path points into (...\WindowsApps\OpenAI.Codex_<version>_...\app\resources\codex.exe), if any. */
function storeAppIn(p) {
  const s = String(p).replace(/\//g, '\\').toLowerCase();
  return Object.keys(STORE_APPS).find((k) => {
    const a = STORE_APPS[k];
    return s.includes(`\\windowsapps\\${a.package.toLowerCase()}_`) && s.endsWith(`\\${a.exe.toLowerCase()}`);
  }) || null;
}

/**
 * Resolve argv[0] to something spawn() can run without a shell. On Windows, npm installs CLIs
 * as .cmd shims, which CreateProcess can't run directly (and which Node refuses to spawn
 * without shell: true). We read the shim, find the JavaScript entry it launches, and run that
 * with node. Any other .cmd/.bat is refused: running it would need cmd.exe to parse arguments.
 * Not on PATH but installed as a Store app (Codex): its current executable. A full path into an
 * older version of that app (the folder moves on every update) is followed to the current one.
 */
export function resolveCommand(argv, { platform = process.platform, env = process.env, nodePath = process.execPath, exists = fs.existsSync, read = (f) => fs.readFileSync(f, 'utf8'), storeApp = findStoreApp } = {}) {
  const [cmd, ...rest] = argv;
  if (platform !== 'win32') return [cmd, ...rest];
  const exts = (env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map((e) => e.toLowerCase());
  const hasDir = /[\\/]/.test(cmd);
  const dirs = hasDir ? [''] : (env.PATH || env.Path || '').split(';').filter(Boolean);
  const candidates = [];
  for (const d of dirs) {
    const base = d ? path.win32.join(d, cmd) : cmd;
    if (path.win32.extname(cmd)) candidates.push(base);
    else for (const e of exts) candidates.push(base + e);
  }
  const found = candidates.find((c) => exists(c));
  if (!found) {
    const name = hasDir ? storeAppIn(cmd) : cmd.toLowerCase().replace(/\.exe$/, '');
    const store = name ? storeApp(name, { platform, exists }) : null;
    if (store) return [store, ...rest];
    if (hasDir) throw new Error(`"${cmd}" doesn't exist; fix the path in watchCommands`);
    throw new Error(`"${cmd}" not found on PATH${STORE_APPS[name] ? `, and ${STORE_APPS[name].name} isn't installed` : ''}; put the full path in watchCommands`);
  }
  const ext = path.win32.extname(found).toLowerCase();
  if (ext === '.exe' || ext === '.com') return [found, ...rest];
  if (ext === '.cmd' || ext === '.bat') {
    // npm's cmd-shim ends with:  ... "%_prog%"  "%dp0%\node_modules\pkg\bin\cli.js" %*
    const m = read(found).match(/"%dp0%\\([^"\r\n]+?\.(?:js|cjs|mjs))"/i);
    if (m) {
      const script = path.win32.join(path.win32.dirname(found), m[1]);
      if (exists(script)) return [nodePath, script, ...rest];
    }
    throw new Error(`${found} is a batch file, which can't be run without a shell; point watchCommands at the .exe (or at node and the script)`);
  }
  return [found, ...rest];
}

/**
 * Does this activity need the agent? Watch starts a whole new agent run, so FYIs don't count:
 * only items now waiting on the agent, or answers to something the agent opened.
 */
export function needsAgent({ item }, agent) {
  if (!item.closed) return item.waiting_on.includes(agent);
  // an answer to what it opened, or a finished item in a plan it runs (time to hand out more)
  return (item.from === agent || item.plan_owner === agent) && item.resolved_by !== agent;
}

/** Why `agent` counts as busy in `project` right now, or null. */
export function busyReason(store, agent, project, { now = Date.now(), busyMs } = {}) {
  const open = openSession(agent, project, { now, busyMs });
  if (open) return `a ${agent} session is ${open.why} here${open.session_id ? ' (' + open.session_id + ')' : ''}`;
  // The agent used ccchat in this repo recently and no hook has seen it go idle since: it is
  // probably mid-turn in a session whose stop hook hasn't run yet.
  const idleAt = Number(store.getMeta(`idle:${agent}|${project}`, 0));
  const recent = store.reposFor(project, agent).find((r) => r.actor === agent && !r.dispatched && r.last_seen > idleAt && now - r.last_seen < busyMs);
  if (recent) return `${agent} used ccchat in ${recent.path} ${Math.round((now - recent.last_seen) / 60000)} min ago`;
  return null;
}

// ------------------------------------------------------------------ the watcher

export class Watcher {
  constructor(ctx, { agents, debounceMs = 20_000, busyMs = 20 * 60_000, pollMs = 10_000, backlog = false, dryRun = false, log, spawnImpl = spawn, now = () => Date.now() } = {}) {
    Object.assign(this, { ctx, agents, debounceMs, busyMs, pollMs, dryRun, spawnImpl, now });
    this.store = ctx.store;
    this.cfg = ctx.cfg;
    this.log = log || ((m) => process.stderr.write(`${new Date().toLocaleTimeString()} ${m}\n`));
    this.pending = new Map(); // agent|project -> { maxRowid, changedAt }
    this.children = new Map(); // agent|project -> child
    this.warned = new Set();
    // Don't wake anyone for activity that was already sitting there before watch started.
    this.floor = backlog ? 0 : this.store.maxRowid();
  }

  /** Activity per project for one agent: events past max(read cursor, last dispatch, floor). */
  activityFor(agent) {
    const state = this.store.state();
    const since = Math.max(this.floor, this.store.getCursor(agent));
    const byProject = new Map();
    for (const a of relevantEvents(this.store, state, agent, since)) {
      const p = a.item.project;
      const pSince = Math.max(this.floor, this.store.getCursor(agent, p), Number(this.store.getMeta(`dispatched:${agent}|${p}`, 0)));
      const events = a.events.filter((e) => e._rowid > pSince);
      if (!events.length) continue;
      if (!byProject.has(p)) byProject.set(p, []);
      byProject.get(p).push({ item: a.item, events });
    }
    return byProject;
  }

  /** One pass: find work, debounce it, and wake whoever is idle. Returns what it decided. */
  tick() {
    const now = this.now();
    const decisions = [];
    const seen = new Set();
    this.store._state = null;
    for (const agent of this.agents) {
      for (const [project, activity] of this.activityFor(agent)) {
        const relevant = activity.filter((a) => needsAgent(a, agent));
        if (!relevant.length) continue;
        const key = `${agent}|${project}`;
        seen.add(key);
        const max = maxRowidOf(activity);
        const p = this.pending.get(key);
        if (!p || p.maxRowid !== max) this.pending.set(key, { maxRowid: max, changedAt: now });
        const quietFor = now - this.pending.get(key).changedAt;
        if (quietFor < this.debounceMs) {
          decisions.push({ agent, project, action: 'debounce', wait: this.debounceMs - quietFor });
          continue;
        }
        decisions.push(this.consider(agent, project, activity, relevant, max));
      }
    }
    for (const k of this.pending.keys()) if (!seen.has(k)) this.pending.delete(k); // read by someone meanwhile
    return decisions;
  }

  consider(agent, project, activity, relevant, max) {
    const key = `${agent}|${project}`;
    const busy = busyReason(this.store, agent, project, { now: this.now(), busyMs: this.busyMs });
    if (busy) {
      // Someone pinged it and is waiting: say why nothing was started (a listening hook needs no note).
      if (!this.dryRun && !/ session is listening /.test(busy)) {
        this.pingNote(agent, relevant, `⏳ ccchat watch didn't start ${agent}: ${busy}. ${agent} gets this when that turn ends. If it stays quiet for ${Math.round(this.busyMs / 60000)} min, watch starts it then.`);
      }
      return this.once(key + busy, { agent, project, action: 'skip', why: busy });
    }
    const lockFile = dispatchLockFile(agent, project);
    const held = readLock(lockFile);
    if (this.children.has(key) || (held && pidAlive(held.pid))) return this.once(key + 'running', { agent, project, action: 'skip', why: 'a run started by watch is still going' });
    // Only ever in a folder the agent itself works in: never another agent's checkout.
    const repo = this.store.reposFor(project, agent).find((r) => r.actor === agent && fs.existsSync(r.path));
    if (!repo) {
      return this.once(key + 'norepo', { agent, project, action: 'skip', why: `no checkout of ${project} where ${agent} has run ccchat on this machine (watch starts an agent only in its own folder; run any ccchat command there as ${agent} once)` });
    }
    const session = this.store.reposFor(project, agent).find((r) => r.actor === agent && r.path === repo.path && r.session_id)?.session_id || null;
    const itemIds = relevant.map((a) => a.item.id);
    const pingIds = relevant.filter((a) => a.item.is_ping).map((a) => a.item.id);
    let argv;
    let mode;
    try {
      const vars = { prompt: wakePrompt(agent, project, itemIds, pingIds), session, agent, project, path: repo.path, items: itemIds.join(','), ccchat_home: homeDir().replace(/\\/g, '/') };
      ({ argv, mode } = buildArgv(templateFor(agent, this.cfg), vars));
      argv = resolveCommand(argv);
    } catch (err) {
      this.markDispatched(agent, project, max);
      if (!this.dryRun) this.note(agent, relevant, `⚠️ couldn't wake ${agent}: ${err.message}`);
      return { agent, project, action: 'error', error: err.message };
    }
    const decision = { agent, project, action: 'wake', mode, cwd: repo.path, argv, items: itemIds };
    if (this.dryRun) return decision;
    if (!acquireLock(lockFile, { agent, project, watcher: process.pid })) return { agent, project, action: 'skip', why: 'another watch holds the dispatch lock' };
    this.markDispatched(agent, project, max);
    this.pending.delete(key);
    try {
      this.start(key, lockFile, decision);
      this.note(agent, relevant, `⏰ woke ${agent}: it was idle, so ccchat watch ${mode === 'resume' ? 'resumed its last session' : 'started a new session'} in ${repo.path}. What that run posts is marked as such.`);
      this.status(agent, project, 'working', { text: `Started by ccchat watch for ${itemIds.slice(0, 3).join(', ')}`, item_id: itemIds[0] });
    } catch (err) {
      releaseLock(lockFile);
      this.note(agent, relevant, `⚠️ couldn't wake ${agent}: ${err.message}`);
      return { ...decision, action: 'error', error: err.message };
    }
    return decision;
  }

  /** Log a skip reason only once per situation, not every tick. */
  once(tag, decision) {
    if (!this.warned.has(tag)) {
      this.warned.add(tag);
      decision.first = true;
    }
    return decision;
  }

  markDispatched(agent, project, max) {
    this.store.setMeta(`dispatched:${agent}|${project}`, max);
  }

  start(key, lockFile, d) {
    const logs = path.join(homeDir(), 'logs');
    fs.mkdirSync(logs, { recursive: true });
    const logFile = path.join(logs, `${slug(d.agent)}@${slug(d.project)}.log`);
    fs.appendFileSync(logFile, `\n==== ${new Date().toISOString()} ${d.mode} in ${d.cwd} for ${d.items.join(', ')}\n==== ${JSON.stringify(d.argv)}\n`);
    const fd = fs.openSync(logFile, 'a');
    const child = this.spawnImpl(d.argv[0], d.argv.slice(1), {
      cwd: d.cwd,
      env: { ...process.env, CCCHAT_DISPATCHED: '1', CCCHAT_AS: d.agent },
      stdio: ['ignore', fd, fd],
      shell: false,
      windowsHide: true,
      detached: true, // a watch restart (or Ctrl-C) shouldn't kill an agent mid-work
    });
    fs.closeSync(fd);
    this.children.set(key, child);
    // The lock follows the agent process, so a restarted watch won't start a second one.
    if (child.pid) updateLock(lockFile, { pid: child.pid, watcher: process.pid, started: this.now() });
    child.on('error', (err) => this.log(`${d.agent} in ${d.project}: failed to start: ${err.message}`));
    child.on('exit', (code, signal) => {
      this.children.delete(key);
      releaseLock(lockFile, child.pid);
      // The run's own hooks normally report what it does. If they didn't (none installed),
      // the "working" line watch wrote is still the latest: close it. (After `watch --once`
      // has returned, the database is closed and there is nobody to tell.)
      try {
        this.store._state = null;
        const last = this.store.state().presence.find((p) => p.actor === d.agent && p.project === d.project);
        if (last?.via === 'watch' && last.state === 'working') this.status(d.agent, d.project, 'idle');
      } catch {}
      this.log(`${d.agent} in ${d.project}: run finished (${signal || 'exit ' + code}); log: ${logFile}`);
    });
    d.log = logFile;
  }

  /** The agent's status line (the phone's Agents view), written on its behalf. */
  status(agent, project, state, data = {}) {
    const clean = Object.fromEntries(Object.entries({ project, state, via: 'watch', ...data }).filter(([, v]) => v != null && v !== ''));
    try {
      this.store.insertEvents([makeEvent(agent, 'agent.status', clean)]);
    } catch (err) {
      this.log(`could not record ${agent}'s status: ${err.message}`);
    }
    this.syncSoon = true;
  }

  /** Once per ask, on each ping among `relevant`: why the pinged agent wasn't started. */
  pingNote(agent, relevant, body) {
    const fresh = relevant.filter((a) => {
      if (!a.item.is_ping) return false;
      const asked = pingInfo(a.item).askedAt;
      if (Number(this.store.getMeta(`pingnote:${a.item.id}`, 0)) >= asked) return false;
      this.store.setMeta(`pingnote:${a.item.id}`, asked);
      return true;
    });
    if (fresh.length) this.note(agent, fresh, body, { quiet: true });
  }

  /** A bookkeeping line on each item, so the human sees on the phone that the agent was woken. */
  note(agent, relevant, body, extra = {}) {
    const ts = Date.now();
    const events = relevant.slice(0, 5).map((a, i) => makeEvent(agent, 'message.add', { id: newMessageId(), item_id: a.item.id, body, system: true, ...extra }, ts + i));
    try {
      this.store.insertEvents(events);
    } catch (err) {
      this.log(`could not post the wake note: ${err.message}`);
    }
    this.syncSoon = true;
  }

  async syncNow() {
    if (!this.cfg.remote) return;
    try {
      await sync(this.store, this.cfg, { timeoutMs: 15_000 });
      this.store._state = null;
      this.syncError = null;
    } catch (err) {
      if (this.syncError !== err.message) this.log(`sync: ${err.message}`);
      this.syncError = err.message;
    }
  }

  report(decisions) {
    for (const d of decisions) {
      if (d.action === 'wake') this.log(`${this.dryRun ? 'would wake' : 'woke'} ${d.agent} in ${d.project} (${d.items.join(', ')}): ${JSON.stringify(d.argv)} in ${d.cwd}`);
      else if (d.action === 'error') this.log(`can't wake ${d.agent} in ${d.project}: ${d.error}`);
      else if (d.action === 'skip' && d.first) this.log(`not waking ${d.agent} in ${d.project}: ${d.why}`);
    }
  }

  /** Run until stopped. With once: a single pass without debounce. */
  async run({ once = false } = {}) {
    const lock = this.dryRun || once ? true : acquireLock(watchLockFile(), { agents: this.agents });
    if (!lock) {
      const cur = readLock(watchLockFile());
      throw new Error(`another ccchat watch is running (pid ${cur?.pid}); stop it first`);
    }
    prunePresence();
    await this.syncNow();
    if (once) {
      const saved = this.debounceMs;
      this.debounceMs = 0;
      const decisions = this.tick();
      this.debounceMs = saved;
      this.report(decisions);
      if (this.syncSoon) await this.syncNow();
      return decisions;
    }
    let dirty = false;
    const sub = this.cfg.remote ? subscribe(this.cfg, () => { dirty = true; }, { onStatus: (s) => this.log(`websocket ${s}`) }) : null;
    let lastSync = Date.now();
    let stop = false;
    const quit = () => {
      stop = true;
    };
    process.once('SIGINT', quit);
    process.once('SIGTERM', quit);
    this.log(`watching for ${this.agents.join(', ')}${this.cfg.remote ? ` (${this.cfg.remote})` : ' (local only)'}; Ctrl-C to stop`);
    try {
      while (!stop) {
        const due = Date.now() - lastSync >= (sub?.connected() ? 60_000 : this.pollMs);
        if (this.cfg.remote && (dirty || due || this.syncSoon)) {
          dirty = false;
          this.syncSoon = false;
          lastSync = Date.now();
          await this.syncNow();
        }
        this.report(this.tick());
        await new Promise((r) => setTimeout(r, 2000));
      }
    } finally {
      sub?.close();
      if (lock !== true) releaseLock(watchLockFile());
      this.log('watch stopped');
    }
  }
}
