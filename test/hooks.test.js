// `ccchat hook stop|prompt|end` and `ccchat install-hooks`: each tool's stdin -> stdout contract,
// the loop guard, Claude's background listener, and config merging. Payload fixtures follow each tool's hook docs:
//   Claude Code  https://code.claude.com/docs/en/hooks              (Stop)
//   Codex        https://developers.openai.com/codex/hooks          (Stop)
//   Copilot CLI  https://docs.github.com/en/copilot/reference/hooks-configuration  (agentStop, and the
//                VS Code-compatible "Stop" form it also reads from .claude/settings.json)
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  ADAPTERS, adapterFor, parseHookInput, looksLikeCopilot, mergeHookConfig, installHook, hookStatus, hookEntry, hookTargets,
} from '../cli/hooks.js';
import { wakeReason } from '../cli/ccchat.js';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'ccchat.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ccchat-hooks-'));
const run = promisify(execFile);
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDECODE|AI_AGENT|CCCHAT_|CODEX_|COPILOT_)/.test(k)));

after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

/** A git checkout whose origin says acme/wake, so ccchat detects the project from the cwd. */
function gitRepo(dir, remote = 'git@github.com:acme/wake.git') {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['remote', 'add', 'origin', remote], { cwd: dir });
  return dir;
}

async function cc(home, args, cwd) {
  const r = await run(process.execPath, [BIN, ...args], { env: { ...baseEnv, CCCHAT_HOME: home, NO_COLOR: '1' }, cwd });
  return r.stdout;
}
const ccJson = async (home, args, cwd) => JSON.parse(await cc(home, [...args, '--json'], cwd));

/** Run the hook like a tool does: JSON on stdin, read stdout. */
function hook(home, agent, payload, args = [], { cwd = tmp, env = {} } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, 'hook', 'stop', '--agent', agent, ...args], { cwd, env: { ...baseEnv, CCCHAT_HOME: home, ...env } });
    let out = '';
    let err = '';
    const t0 = Date.now();
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('close', (code) => resolve({ code, out, err, ms: Date.now() - t0, end: Date.now(), json: tryJson(out) }));
    child.stdin.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
  });
}
const tryJson = (s) => {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
};
/** Stdout must be exactly one JSON object and nothing else. */
function assertCleanJson(r) {
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out.trim().split('\n').length, 1, `stdout has extra lines: ${r.out}`);
  assert.ok(r.json && typeof r.json === 'object', `stdout is not JSON: ${r.out}`);
}

const fixtures = (cwd, session) => ({
  claude: {
    session_id: session,
    transcript_path: '/home/u/.claude/projects/x/00893aaf.jsonl',
    cwd,
    permission_mode: 'default',
    hook_event_name: 'Stop',
    stop_hook_active: false,
    last_assistant_message: "I've asked the human which port to use.",
  },
  codex: {
    session_id: session,
    turn_id: 'turn-1',
    transcript_path: null,
    cwd,
    hook_event_name: 'Stop',
    model: 'gpt-5.1-codex',
    permission_mode: 'default',
    stop_hook_active: false,
    last_assistant_message: 'Waiting on the human.',
  },
  copilot: {
    sessionId: session,
    timestamp: 1704614400000,
    cwd,
    transcriptPath: '/home/u/.copilot/session-state/x.jsonl',
    stopReason: 'end_turn',
    stop_hook_active: false,
  },
});
const copilotVsCodeForm = (cwd, session) => ({
  hook_event_name: 'Stop',
  session_id: session,
  timestamp: '2026-01-07T08:00:00.000Z',
  cwd,
  transcript_path: '/home/u/.copilot/session-state/x.jsonl',
  stop_reason: 'end_turn',
  stop_hook_active: false,
});

// ------------------------------------------------------------------ adapters (unit)

test('adapters read each tool payload', () => {
  const f = fixtures('/r', 's1');
  assert.deepEqual(ADAPTERS.claude.parse(f.claude), { sessionId: 's1', cwd: '/r', stopHookActive: false, event: 'Stop' });
  assert.deepEqual(ADAPTERS.codex.parse({ ...f.codex, stop_hook_active: true }), { sessionId: 's1', cwd: '/r', stopHookActive: true, event: 'Stop' });
  assert.deepEqual(ADAPTERS.copilot.parse(f.copilot), { sessionId: 's1', cwd: '/r', stopHookActive: false, event: 'agentStop' });
  assert.deepEqual(ADAPTERS.copilot.parse(copilotVsCodeForm('/r', 's2')), { sessionId: 's2', cwd: '/r', stopHookActive: false, event: 'Stop' });
  // Copilot also runs Stop hooks from .claude/settings.json: the Claude adapter must spot that
  assert.equal(ADAPTERS.claude.foreign(copilotVsCodeForm('/r', 's2')), 'copilot');
  assert.equal(ADAPTERS.claude.foreign(f.copilot), 'copilot');
  assert.equal(ADAPTERS.claude.foreign(f.claude), null);
  assert.equal(ADAPTERS.codex.foreign(f.codex), null);
  assert.equal(looksLikeCopilot(f.claude), false);
  assert.equal(ADAPTERS.copilot.blockCap, 8);
  assert.throws(() => adapterFor('devin'), /--agent/);
  assert.deepEqual(parseHookInput(''), {});
  assert.deepEqual(parseHookInput('not json'), {});
  assert.deepEqual(parseHookInput('[1,2]'), {});
  assert.deepEqual(parseHookInput('{"cwd":"/x"}\n'), { cwd: '/x' });
});

test('block output uses only fields each tool documents', () => {
  const codexAllowed = new Set(['decision', 'reason', 'continue', 'stopReason', 'systemMessage', 'suppressOutput']);
  for (const agent of ['claude', 'codex', 'copilot']) {
    const a = adapterFor(agent);
    assert.deepEqual(JSON.parse(a.allow()), {});
    const b = JSON.parse(a.block('new activity'));
    assert.deepEqual(b, { decision: 'block', reason: 'new activity' });
    for (const k of Object.keys(b)) assert.ok(codexAllowed.has(k), `${agent}: ${k}`);
  }
  const long = wakeReason('codex', 'acme/wake', 'x'.repeat(40_000));
  assert.ok(long.length < 17_000);
  assert.match(long, /truncated; run: ccchat inbox --peek --as codex/);
});

// ------------------------------------------------------------------ hook stop (end to end)

test('hook: nothing waiting -> lets the agent stop with {} at once, for every tool', async () => {
  const home = path.join(tmp, 'h-idle');
  const repo = gitRepo(path.join(tmp, 'idle-repo'));
  await cc(home, ['question', 'Which port?', '--as', 'claude', '--to', 'me'], repo); // own activity is not news
  for (const [agent, payload] of Object.entries(fixtures(repo, 'sess-idle'))) {
    const r = await hook(home, agent, payload);
    assertCleanJson(r);
    assert.deepEqual(r.json, {}, `${agent}: ${r.err}`);
    assert.match(r.err, /nothing waiting/);
    assert.ok(r.ms < 10_000, `${agent} took ${r.ms}ms: a stop hook never waits`);
  }
  const all = (await ccJson(home, ['agents', '--here', '--as', 'me'], repo)).agents;
  assert.deepEqual(all.map((a) => [a.actor, a.state]), [['claude', 'idle'], ['codex', 'idle'], ['copilot', 'idle']]);
});

test('hook: news waiting at the end of a turn is handed over at once; never twice', async () => {
  const home = path.join(tmp, 'h-wake');
  const repo = gitRepo(path.join(tmp, 'wake-repo'));
  for (const agent of ['claude', 'codex', 'copilot']) {
    const q = (await ccJson(home, ['question', `${agent}: which port?`, '--as', agent, '--to', 'me'], repo)).item.id;
    await cc(home, ['reply', q, '-m', `use 8080 (${agent}); "quotes" & $(no) \`shell\``, '--as', 'me'], repo);
    const payload = fixtures(repo, `sess-${agent}`)[agent];
    const r = await hook(home, agent, payload);
    assertCleanJson(r);
    assert.equal(r.json.decision, 'block', `${agent}: ${r.err}`);
    assert.ok(r.ms < 10_000, `${agent} took ${r.ms}ms`);
    assert.match(r.json.reason, new RegExp(`new activity for you \\(${agent}\\) in acme/wake was waiting`));
    assert.ok(r.json.reason.includes(`use 8080 (${agent}); "quotes" & $(no) \`shell\``), r.json.reason);
    assert.match(r.json.reason, new RegExp(q));
    // the phone now shows it working on what it was handed
    const w = (await ccJson(home, ['agents', '--here', '--as', 'me'], repo)).agents.find((a) => a.actor === agent);
    assert.deepEqual([w.state, w.text, w.focus?.id], ['working', `Picking up ${q}`, q]);
    // the tool runs the hook again after the agent's next turn (stop_hook_active: true):
    // the cursor moved, so the same reply is not handed over again
    const again = await hook(home, agent, { ...payload, stop_hook_active: true });
    assertCleanJson(again);
    assert.deepEqual(again.json, {}, `${agent} re-blocked: ${again.err}`);
  }
  const inbox = await ccJson(home, ['inbox', '--as', 'claude', '--peek'], repo);
  assert.equal(inbox.new_activity.length, 0);
  const all = (await ccJson(home, ['agents', '--here', '--as', 'me'], repo)).agents;
  assert.deepEqual(all.map((a) => [a.actor, a.state]), [['claude', 'idle'], ['codex', 'idle'], ['copilot', 'idle']]);
});

/** Run Claude's background listener like Claude Code does (`async` + `asyncRewake`): exit 2 + stderr wakes it. */
function listen(home, payload, { cwd = tmp, env = {} } = {}) {
  return hook(home, 'claude', payload, ['--listen', '--timeout', '60'], { cwd, env });
}
const sessionFiles = (home, agent) => {
  try {
    return fs.readdirSync(path.join(home, 'sessions')).filter((n) => n.startsWith(`${agent}@acme_wake@`));
  } catch {
    return [];
  }
};
const until = async (fn, ms = 20_000) => {
  for (let t = Date.now(); !fn() && Date.now() - t < ms; ) await new Promise((r) => setTimeout(r, 200));
  return fn();
};

test("hook: Claude's listener waits in the background, wakes Claude with exit 2, and bows out when you type", async () => {
  const home = path.join(tmp, 'h-listen');
  const repo = gitRepo(path.join(tmp, 'listen-repo'));
  const payload = fixtures(repo, 'sess-l').claude;
  const q = (await ccJson(home, ['question', 'Which port?', '--as', 'claude', '--to', 'me'], repo)).item.id;
  const waiting = listen(home, payload);
  assert.ok(await until(() => sessionFiles(home, 'claude').length === 1), 'listener presence');
  const st = (await ccJson(home, ['agents', '--here', '--as', 'me'], repo)).agents.find((a) => a.actor === 'claude');
  assert.equal(st.state, 'listening');
  const sent = Date.now();
  await cc(home, ['reply', q, '-m', 'use 8080', '--as', 'me'], repo);
  const r = await waiting;
  assert.equal(r.code, 2, 'exit 2 wakes Claude');
  assert.equal(r.out, '', 'nothing on stdout');
  assert.ok(Date.now() - sent < 15_000);
  assert.match(r.err, /^ccchat: new activity for you \(claude\) in acme\/wake arrived, so ccchat woke you/);
  assert.match(r.err, /use 8080/);
  assert.doesNotMatch(r.err, /ccchat hook:/, 'no log lines in what Claude reads');

  // already something waiting: it wakes Claude right away
  const q2 = (await ccJson(home, ['question', 'Which DB?', '--as', 'claude', '--to', 'me'], repo)).item.id;
  await cc(home, ['reply', q2, '-m', 'sqlite', '--as', 'me'], repo);
  const now = await listen(home, payload);
  assert.equal(now.code, 2);
  assert.ok(now.ms < 10_000);
  assert.match(now.err, /sqlite/);

  // you type into the session: the prompt hook takes the session over and the listener stops quietly
  const quiet = listen(home, payload);
  assert.ok(await until(() => sessionFiles(home, 'claude').some((n) => JSON.parse(fs.readFileSync(path.join(home, 'sessions', n), 'utf8')).state === 'waiting')));
  const p = await promptHook(home, 'claude', { ...payload, hook_event_name: 'UserPromptSubmit', prompt: 'hi' });
  assert.equal(p.code, 0);
  const gone = await quiet;
  assert.equal(gone.code, 0);
  assert.equal(gone.err, '');

  // the session closes: the end hook removes its presence, and it shows as idle
  const end = await endHook(home, 'claude', { ...payload, hook_event_name: 'SessionEnd', reason: 'prompt_input_exit' });
  assert.equal(end.code, 0);
  assert.deepEqual(sessionFiles(home, 'claude'), []);
  const after = (await ccJson(home, ['agents', '--here', '--as', 'me'], repo)).agents.find((a) => a.actor === 'claude');
  assert.deepEqual([after.state, after.text], ['idle', 'Session closed']);
});

function promptHook(home, agent, payload) {
  return runHook(home, ['hook', 'prompt', '--agent', agent], payload);
}
function endHook(home, agent, payload) {
  return runHook(home, ['hook', 'end', '--agent', agent], payload);
}
function runHook(home, args, payload) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { cwd: tmp, env: { ...baseEnv, CCCHAT_HOME: home } });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('close', (code) => resolve({ code, out, err }));
    child.stdin.end(JSON.stringify(payload));
  });
}

test('hook: the prompt hook says when ccchat has unread news for the agent', async () => {
  const home = path.join(tmp, 'h-prompt');
  const repo = gitRepo(path.join(tmp, 'prompt-repo'));
  const payload = { ...fixtures(repo, 'sess-p').codex, hook_event_name: 'UserPromptSubmit', prompt: 'carry on' };
  const none = await promptHook(home, 'codex', payload);
  assert.equal(none.out, '');
  const q = (await ccJson(home, ['question', 'Which port?', '--as', 'codex', '--to', 'me'], repo)).item.id;
  await cc(home, ['reply', q, '-m', 'use 8080', '--as', 'me'], repo);
  const some = await promptHook(home, 'codex', payload);
  assert.match(some.out, new RegExp(`ccchat: 1 item has news for you in acme/wake: ${q}\\. Read them with: ccchat inbox --as codex`));
  const st = (await ccJson(home, ['agents', '--here', '--as', 'me'], repo)).agents.find((a) => a.actor === 'codex');
  assert.equal(st.state, 'working');
});

test('hook: an @mention from another agent goes to just that agent', async () => {
  const home = path.join(tmp, 'h-mention');
  const repo = gitRepo(path.join(tmp, 'mention-repo'));
  const q = (await ccJson(home, ['question', 'Does the API do this?', '--as', 'claude', '--to', 'me'], repo)).item.id;
  const f = fixtures(repo, 'sess-m');
  await cc(home, ['reply', q, '-m', '@codex do we already support this?', '--as', 'claude'], repo);
  const r = await hook(home, 'codex', f.codex);
  assert.equal(r.json.decision, 'block', r.err);
  assert.match(r.json.reason, /do we already support this/);
  // copilot was not mentioned: nothing for it
  const cp = await hook(home, 'copilot', f.copilot);
  assert.deepEqual(cp.json, {});
  // codex answers without a mention: the ball goes back to claude
  const rep = await ccJson(home, ['reply', q, '-m', 'yes, since v2', '--as', 'codex'], repo);
  assert.deepEqual(rep.item.waiting_on, ['claude']);
  const c = await hook(home, 'claude', f.claude);
  assert.equal(c.json.decision, 'block', c.err);
  assert.match(c.json.reason, /yes, since v2/);
});

test('hook: an answer the agent already saw with `wait ID` is not handed over again', async () => {
  const home = path.join(tmp, 'h-waited');
  const repo = gitRepo(path.join(tmp, 'waited-repo'));
  const f = fixtures(repo, 'sess-w').claude;
  const q = (await ccJson(home, ['question', 'Deploy now?', '--as', 'claude', '--to', 'me'], repo)).item.id;
  const waiting = cc(home, ['wait', q, '--as', 'claude', '--timeout', '20', '--interval', '1'], repo);
  await new Promise((r) => setTimeout(r, 1500));
  await cc(home, ['resolve', q, '-m', "I'll deploy it myself", '--as', 'me'], repo);
  assert.match(await waiting, /deploy it myself/);
  const r = await hook(home, 'claude', f);
  assert.deepEqual(r.json, {}, `handed over again what wait already showed: ${r.json?.reason}`);

  // but waiting on one item never swallows unread news on another
  const q2 = (await ccJson(home, ['question', 'Push main?', '--as', 'claude', '--to', 'me'], repo)).item.id;
  const q3 = (await ccJson(home, ['question', 'Which port?', '--as', 'claude', '--to', 'me'], repo)).item.id;
  await cc(home, ['reply', q3, '-m', 'use 8080', '--as', 'me'], repo);
  const waiting2 = cc(home, ['wait', q2, '--as', 'claude', '--timeout', '20', '--interval', '1'], repo);
  await new Promise((r) => setTimeout(r, 1500));
  await cc(home, ['resolve', q2, '-m', 'push it', '--as', 'me'], repo);
  assert.match(await waiting2, /push it/);
  const r2 = await hook(home, 'claude', f);
  assert.equal(r2.json.decision, 'block', r2.err);
  assert.match(r2.json.reason, /use 8080/);
});

test('hook: the Claude hook steps aside for a Copilot payload; CCCHAT_HOOK=0 disables it; bad input is safe', async () => {
  const home = path.join(tmp, 'h-misc');
  const repo = gitRepo(path.join(tmp, 'misc-repo'));
  const r = await hook(home, 'claude', copilotVsCodeForm(repo, 'cp'));
  assertCleanJson(r);
  assert.deepEqual(r.json, {});
  assert.ok(r.ms < 10_000);
  assert.match(r.err, /comes from copilot/);

  const off = await hook(home, 'codex', fixtures(repo, 'x').codex, [], { env: { CCCHAT_HOOK: '0' } });
  assertCleanJson(off);
  assert.deepEqual(off.json, {});

  const junk = await hook(home, 'claude', 'this is not json', [], { cwd: repo });
  assertCleanJson(junk);
  assert.deepEqual(junk.json, {});

  const bad = await hook(home, 'devin', {}, []);
  assertCleanJson(bad);
  assert.deepEqual(bad.json, {});
});

test('hook: Copilot ignores more than 8 blocks in a row, so the hook stops trying at 8', async () => {
  const home = path.join(tmp, 'h-cap');
  const repo = gitRepo(path.join(tmp, 'cap-repo'));
  const f = fixtures(repo, 'sess-cap').copilot;
  fs.mkdirSync(path.join(home, 'sessions'), { recursive: true });
  const file = path.join(home, 'sessions', 'copilot@acme_wake@sess-cap.json');
  fs.writeFileSync(file, JSON.stringify({ agent: 'copilot', project: 'acme/wake', session_id: 'sess-cap', state: 'working', blocks: 8, pid: 1, heartbeat: Date.now() }));
  const r = await hook(home, 'copilot', { ...f, stop_hook_active: true });
  assertCleanJson(r);
  assert.deepEqual(r.json, {});
  assert.match(r.err, /more than 8 blocks/);
  // a fresh stop (stop_hook_active false) starts a new streak
  const fresh = await hook(home, 'copilot', f);
  assert.match(fresh.err, /nothing waiting/);
});

// ------------------------------------------------------------------ install-hooks

test('merge: adds next to existing hooks, idempotent, refreshes, removes only ours', () => {
  const userHook = { type: 'command', command: 'npm run lint', timeout: 30 };
  const existing = { model: 'opus', hooks: { Stop: [{ hooks: [userHook] }], PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'guard' }] }] } };
  const a = mergeHookConfig('claude', existing);
  assert.equal(a.action, 'added');
  assert.equal(a.config.model, 'opus');
  assert.deepEqual(a.config.hooks.PreToolUse, existing.hooks.PreToolUse);
  assert.deepEqual(a.config.hooks.Stop[0], { hooks: [userHook] });
  // Claude's stop hook runs in the background and may wake Claude later
  assert.deepEqual(a.config.hooks.Stop[1], { hooks: [{ type: 'command', command: 'ccchat hook stop --agent claude --listen', async: true, asyncRewake: true, timeout: 43_260 }] });
  assert.equal(existing.hooks.Stop.length, 1, 'input not mutated');

  assert.equal(mergeHookConfig('claude', a.config).action, 'unchanged');
  // a different listen time refreshes our entry in place and keeps the user's extra fields
  a.config.hooks.Stop[1].hooks[0].statusMessage = 'listening for ccchat';
  const u = mergeHookConfig('claude', a.config, { listenSeconds: 1200 });
  assert.equal(u.action, 'updated');
  assert.deepEqual(u.config.hooks.Stop[1].hooks[0], { type: 'command', command: 'ccchat hook stop --agent claude --listen --timeout 1200', async: true, asyncRewake: true, timeout: 1260, statusMessage: 'listening for ccchat' });
  assert.equal(u.config.hooks.Stop.length, 2);

  const r = mergeHookConfig('claude', u.config, { remove: true });
  assert.equal(r.action, 'removed');
  assert.deepEqual(r.config, existing);
  assert.equal(mergeHookConfig('claude', existing, { remove: true }).action, 'absent');

  // Copilot: flat entries under agentStop, bash + powershell, timeoutSec, version 1; never waits
  const c = mergeHookConfig('copilot', {});
  assert.deepEqual(c.config, { version: 1, hooks: { agentStop: [{ type: 'command', bash: 'ccchat hook stop --agent copilot', powershell: 'ccchat hook stop --agent copilot', timeoutSec: 30 }] } });
  assert.equal(mergeHookConfig('copilot', c.config).action, 'unchanged');
  // Codex: same nesting as Claude under "Stop"; never waits
  assert.deepEqual(mergeHookConfig('codex', {}).config, { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'ccchat hook stop --agent codex', timeout: 30 }] }] } });
  // an old hook that waited in the foreground is replaced, and an entry pointing at a full path still counts as ours
  const old = { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node "C:/tools/ccchat.js" hook stop --agent codex --timeout 3300', timeout: 3360 }] }] } };
  const up = mergeHookConfig('codex', old);
  assert.equal(up.action, 'updated');
  assert.deepEqual(up.config.hooks.Stop[0].hooks[0], { type: 'command', command: 'ccchat hook stop --agent codex', timeout: 30 });
  assert.throws(() => mergeHookConfig('claude', { hooks: [] }), /not an object/);
  // the prompt and end hooks are quick too; the end hook goes on each tool's session-end event
  assert.deepEqual(hookEntry('codex', 'prompt'), { type: 'command', command: 'ccchat hook prompt --agent codex', timeout: 15 });
  assert.deepEqual(Object.keys(mergeHookConfig('claude', {}, { kind: 'end' }).config.hooks), ['SessionEnd']);
  assert.deepEqual(Object.keys(mergeHookConfig('copilot', {}, { kind: 'end' }).config.hooks), ['sessionEnd']);
  assert.equal(hookEntry('claude', 'end').timeout, 5);
});

test('installHook writes the right files, twice is a no-op, and never overwrites what it cannot parse', () => {
  const base = path.join(tmp, 'install');
  const env = { CODEX_HOME: path.join(tmp, 'codexhome'), COPILOT_HOME: path.join(tmp, 'copilothome') };
  fs.mkdirSync(path.join(base, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(base, '.claude', 'settings.json'), JSON.stringify({ permissions: { allow: ['Bash(ccchat:*)'] } }));
  const first = ['claude', 'codex', 'copilot'].map((a) => installHook(a, { base, env }));
  assert.deepEqual(first.map((r) => r.action), ['added', 'added', 'added']);
  assert.deepEqual(first.map((r) => path.relative(base, r.file).replace(/\\/g, '/')), ['.claude/settings.json', '.codex/hooks.json', '.github/hooks/ccchat.json']);
  const claudeCfg = JSON.parse(fs.readFileSync(path.join(base, '.claude', 'settings.json'), 'utf8'));
  assert.deepEqual(claudeCfg.permissions, { allow: ['Bash(ccchat:*)'] });
  const snapshot = ['.claude/settings.json', '.codex/hooks.json', '.github/hooks/ccchat.json'].map((f) => fs.readFileSync(path.join(base, f), 'utf8'));
  const second = ['claude', 'codex', 'copilot'].map((a) => installHook(a, { base, env }));
  assert.deepEqual(second.map((r) => r.action), ['unchanged', 'unchanged', 'unchanged']);
  assert.deepEqual(['.claude/settings.json', '.codex/hooks.json', '.github/hooks/ccchat.json'].map((f) => fs.readFileSync(path.join(base, f), 'utf8')), snapshot);

  assert.deepEqual(hookStatus('codex', { base, env }).map((w) => w.global), [false]);
  assert.equal(hookTargets('codex', { global: true, env }), path.join(env.CODEX_HOME, 'hooks.json'));
  assert.equal(hookTargets('copilot', { global: true, env }), path.join(env.COPILOT_HOME, 'hooks', 'ccchat.json'));

  // remove: Claude keeps the rest of its settings; the Copilot file was all ours, so it goes
  assert.equal(installHook('claude', { base, env, remove: true }).action, 'removed');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(base, '.claude', 'settings.json'), 'utf8')), { permissions: { allow: ['Bash(ccchat:*)'] } });
  assert.equal(installHook('copilot', { base, env, remove: true }).deletedFile, true);
  assert.equal(fs.existsSync(path.join(base, '.github', 'hooks', 'ccchat.json')), false);

  // dry run writes nothing
  assert.equal(installHook('copilot', { base, env, dryRun: true }).action, 'added');
  assert.equal(fs.existsSync(path.join(base, '.github', 'hooks', 'ccchat.json')), false);

  // JSONC or broken files are refused, not overwritten
  const broken = '{ // my settings\n  "model": "opus", }';
  fs.writeFileSync(path.join(base, '.claude', 'settings.json'), broken);
  assert.throws(() => installHook('claude', { base, env }), /not plain JSON/);
  assert.equal(fs.readFileSync(path.join(base, '.claude', 'settings.json'), 'utf8'), broken);
});

test('install-hooks CLI prints what changed; doctor reports it', async () => {
  const home = path.join(tmp, 'h-cli');
  const repo = gitRepo(path.join(tmp, 'cli-repo'));
  const fakeHome = path.join(tmp, 'cli-userhome'); // keep the real ~/.claude, ~/.codex, ~/.copilot out of it
  const env = { ...baseEnv, CCCHAT_HOME: home, NO_COLOR: '1', HOME: fakeHome, USERPROFILE: fakeHome, CODEX_HOME: path.join(fakeHome, '.codex'), COPILOT_HOME: path.join(fakeHome, '.copilot') };
  const ccx = async (args) => (await run(process.execPath, [BIN, ...args], { env, cwd: repo })).stdout;
  const out1 = await ccx(['install-hooks', '--agents', 'claude,codex']);
  assert.match(out1, /claude.*added/);
  assert.match(out1, /codex.*added/);
  assert.match(out1, /\.claude[\\/]settings\.json/);
  assert.match(out1, /\/hooks/); // Codex trust reminder
  // what node gets from PowerShell for an unquoted claude,codex (npm's ccchat.ps1 joins the array with spaces)
  const out2 = await ccx(['install-hooks', '--agents', 'claude codex']);
  assert.match(out2, /claude.*unchanged/);
  assert.match(out2, /codex.*unchanged/);
  assert.doesNotMatch(out2, /added|updated/);
  const doc = JSON.parse(await ccx(['doctor', '--json', '--as', 'claude']));
  assert.equal(doc.hooks.claude.length, 1);
  assert.equal(doc.hooks.codex.length, 1);
  assert.equal(doc.hooks.copilot.length, 0);
});
