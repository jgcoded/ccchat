// `ccchat hook stop` and `ccchat install-hooks`: each tool's stdin -> stdout contract, the loop
// guard, and config merging. Payload fixtures follow each tool's hook docs:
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

test('hook: nothing new -> lets the agent stop with {}, for every tool', async () => {
  const home = path.join(tmp, 'h-idle');
  const repo = gitRepo(path.join(tmp, 'idle-repo'));
  await cc(home, ['question', 'Which port?', '--as', 'claude', '--to', 'me'], repo); // own activity is not news
  for (const [agent, payload] of Object.entries(fixtures(repo, 'sess-idle'))) {
    const r = await hook(home, agent, payload, ['--timeout', '1']);
    assertCleanJson(r);
    assert.deepEqual(r.json, {}, `${agent}: ${r.err}`);
    assert.match(r.err, /nothing new/);
  }
});

test('hook: a reply wakes each tool with its inbox; the loop guard never re-blocks on the same activity', async () => {
  const home = path.join(tmp, 'h-wake');
  const repo = gitRepo(path.join(tmp, 'wake-repo'));
  for (const agent of ['claude', 'codex', 'copilot']) {
    const q = (await ccJson(home, ['question', `${agent}: which port?`, '--as', agent, '--to', 'me'], repo)).item.id;
    const payload = fixtures(repo, `sess-${agent}`)[agent];
    const waiting = hook(home, agent, payload, ['--timeout', '30']);
    // the hook announces itself as a waiting session (a slow machine needs a few seconds to get there)
    const listening = () => {
      try {
        return fs.readdirSync(path.join(home, 'sessions')).filter((n) => n.startsWith(`${agent}@acme_wake@`));
      } catch {
        return [];
      }
    };
    for (let t = Date.now(); !listening().length && Date.now() - t < 20_000; ) await new Promise((r) => setTimeout(r, 200));
    assert.equal(listening().length, 1, `${agent} presence`);
    // ... and as "listening" for the phone's Agents view
    const st = await ccJson(home, ['agents', '--here', '--as', 'me'], repo);
    assert.equal(st.agents.find((a) => a.actor === agent).state, 'listening', `${agent} status`);
    const sent = Date.now();
    await cc(home, ['reply', q, '-m', `use 8080 (${agent}); "quotes" & $(no) \`shell\``, '--as', 'me'], repo);
    const r = await waiting;
    assertCleanJson(r);
    assert.equal(r.json.decision, 'block', `${agent}: ${r.err}`);
    assert.ok(r.end - sent < 15_000, `${agent} woke ${r.end - sent}ms after the reply`);
    assert.match(r.json.reason, new RegExp(`new activity for you \\(${agent}\\) in acme/wake`));
    assert.ok(r.json.reason.includes(`use 8080 (${agent}); "quotes" & $(no) \`shell\``), r.json.reason);
    assert.match(r.json.reason, new RegExp(q));
    if (agent === 'claude') {
      // the phone now shows it working on what woke it
      const w = (await ccJson(home, ['agents', '--here', '--as', 'me'], repo)).agents.find((a) => a.actor === agent);
      assert.deepEqual([w.state, w.text, w.focus?.id], ['working', `Picking up ${q}`, q]);
    }

    // the tool runs the hook again after the agent's next turn (stop_hook_active: true):
    // the cursor moved, so the same reply must not block again
    const again = await hook(home, agent, { ...payload, stop_hook_active: true }, ['--timeout', '1']);
    assertCleanJson(again);
    assert.deepEqual(again.json, {}, `${agent} re-blocked: ${again.err}`);
  }
  // each wake-up advanced only that agent's cursor, and only past activity that was for it
  const inbox = await ccJson(home, ['inbox', '--as', 'claude', '--peek'], repo);
  assert.equal(inbox.new_activity.length, 0);
  // and the last stop found nothing new, so each one is idle now
  const all = (await ccJson(home, ['agents', '--here', '--as', 'me'], repo)).agents;
  assert.deepEqual(all.map((a) => [a.actor, a.state]), [['claude', 'idle'], ['codex', 'idle'], ['copilot', 'idle']]);
});

test('hook: an @mention from another agent wakes just that agent', async () => {
  const home = path.join(tmp, 'h-mention');
  const repo = gitRepo(path.join(tmp, 'mention-repo'));
  const q = (await ccJson(home, ['question', 'Does the API do this?', '--as', 'claude', '--to', 'me'], repo)).item.id;
  const f = fixtures(repo, 'sess-m');
  const codexWait = hook(home, 'codex', f.codex, ['--timeout', '30']);
  await new Promise((r) => setTimeout(r, 1200));
  await cc(home, ['reply', q, '-m', '@codex do we already support this?', '--as', 'claude'], repo);
  const r = await codexWait;
  assert.equal(r.json.decision, 'block', r.err);
  assert.match(r.json.reason, /do we already support this/);
  // copilot was not mentioned: nothing for it
  const cp = await hook(home, 'copilot', f.copilot, ['--timeout', '1']);
  assert.deepEqual(cp.json, {});
  // codex answers without a mention: the ball goes back to claude, whose hook wakes
  const claudeWait = hook(home, 'claude', f.claude, ['--timeout', '30']);
  await new Promise((r) => setTimeout(r, 1200));
  const rep = await ccJson(home, ['reply', q, '-m', 'yes, since v2', '--as', 'codex'], repo);
  assert.deepEqual(rep.item.waiting_on, ['claude']);
  const c = await claudeWait;
  assert.equal(c.json.decision, 'block', c.err);
  assert.match(c.json.reason, /yes, since v2/);
});

test('hook: an answer the agent already saw with `wait ID` does not wake it again', async () => {
  const home = path.join(tmp, 'h-waited');
  const repo = gitRepo(path.join(tmp, 'waited-repo'));
  const f = fixtures(repo, 'sess-w').claude;
  const q = (await ccJson(home, ['question', 'Deploy now?', '--as', 'claude', '--to', 'me'], repo)).item.id;
  const waiting = cc(home, ['wait', q, '--as', 'claude', '--timeout', '20', '--interval', '1'], repo);
  await new Promise((r) => setTimeout(r, 1500));
  await cc(home, ['resolve', q, '-m', "I'll deploy it myself", '--as', 'me'], repo);
  assert.match(await waiting, /deploy it myself/);
  const r = await hook(home, 'claude', f, ['--timeout', '1']);
  assert.deepEqual(r.json, {}, `woke again for what wait already showed: ${r.json?.reason}`);

  // but waiting on one item never swallows unread news on another
  const q2 = (await ccJson(home, ['question', 'Push main?', '--as', 'claude', '--to', 'me'], repo)).item.id;
  const q3 = (await ccJson(home, ['question', 'Which port?', '--as', 'claude', '--to', 'me'], repo)).item.id;
  await cc(home, ['reply', q3, '-m', 'use 8080', '--as', 'me'], repo);
  const waiting2 = cc(home, ['wait', q2, '--as', 'claude', '--timeout', '20', '--interval', '1'], repo);
  await new Promise((r) => setTimeout(r, 1500));
  await cc(home, ['resolve', q2, '-m', 'push it', '--as', 'me'], repo);
  assert.match(await waiting2, /push it/);
  const r2 = await hook(home, 'claude', f, ['--timeout', '5']);
  assert.equal(r2.json.decision, 'block', r2.err);
  assert.match(r2.json.reason, /use 8080/);
});

test('hook: the Claude hook steps aside for a Copilot payload; CCCHAT_HOOK=0 disables it; bad input is safe', async () => {
  const home = path.join(tmp, 'h-misc');
  const repo = gitRepo(path.join(tmp, 'misc-repo'));
  const r = await hook(home, 'claude', copilotVsCodeForm(repo, 'cp'), ['--timeout', '60']);
  assertCleanJson(r);
  assert.deepEqual(r.json, {});
  assert.ok(r.ms < 10_000);
  assert.match(r.err, /comes from copilot/);

  const off = await hook(home, 'codex', fixtures(repo, 'x').codex, ['--timeout', '60'], { env: { CCCHAT_HOOK: '0' } });
  assertCleanJson(off);
  assert.deepEqual(off.json, {});

  const junk = await hook(home, 'claude', 'this is not json', ['--timeout', '1'], { cwd: repo });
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
  const r = await hook(home, 'copilot', { ...f, stop_hook_active: true }, ['--timeout', '60']);
  assertCleanJson(r);
  assert.deepEqual(r.json, {});
  assert.ok(r.ms < 10_000);
  assert.match(r.err, /more than 8 blocks/);
  // a fresh stop (stop_hook_active false) starts a new streak and waits normally
  const fresh = await hook(home, 'copilot', f, ['--timeout', '1']);
  assert.match(fresh.err, /nothing new/);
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
  assert.deepEqual(a.config.hooks.Stop[1], { hooks: [{ type: 'command', command: 'ccchat hook stop --agent claude', timeout: 660 }] });
  assert.equal(existing.hooks.Stop.length, 1, 'input not mutated');

  assert.equal(mergeHookConfig('claude', a.config).action, 'unchanged');
  // a different wait refreshes our entry in place and keeps the user's extra fields
  a.config.hooks.Stop[1].hooks[0].statusMessage = 'listening for ccchat';
  const u = mergeHookConfig('claude', a.config, { waitSeconds: 1200 });
  assert.equal(u.action, 'updated');
  assert.deepEqual(u.config.hooks.Stop[1].hooks[0], { type: 'command', command: 'ccchat hook stop --agent claude --timeout 1200', timeout: 1260, statusMessage: 'listening for ccchat' });
  assert.equal(u.config.hooks.Stop.length, 2);

  const r = mergeHookConfig('claude', u.config, { remove: true });
  assert.equal(r.action, 'removed');
  assert.deepEqual(r.config, existing);
  assert.equal(mergeHookConfig('claude', existing, { remove: true }).action, 'absent');

  // Copilot: flat entries under agentStop, bash + powershell, timeoutSec, version 1
  const c = mergeHookConfig('copilot', {});
  assert.deepEqual(c.config, { version: 1, hooks: { agentStop: [{ type: 'command', bash: 'ccchat hook stop --agent copilot', powershell: 'ccchat hook stop --agent copilot', timeoutSec: 660 }] } });
  assert.equal(mergeHookConfig('copilot', c.config).action, 'unchanged');
  // Codex: same nesting as Claude under "Stop"
  assert.deepEqual(mergeHookConfig('codex', {}).config, { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'ccchat hook stop --agent codex', timeout: 660 }] }] } });
  // an entry pointing at a full path to ccchat still counts as ours
  const full = { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node "C:/tools/ccchat.js" hook stop --agent codex', timeout: 660 }] }] } };
  assert.notEqual(mergeHookConfig('codex', full).action, 'added');
  assert.throws(() => mergeHookConfig('claude', { hooks: [] }), /not an object/);
  // the hook outlives the wait it runs
  for (const a of ['claude', 'codex']) assert.ok(hookEntry(a, 600).timeout > 600);
  assert.ok(hookEntry('copilot', 600).timeoutSec > 600);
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
  const out2 = await ccx(['install-hooks', '--agents', 'claude,codex']);
  assert.match(out2, /unchanged/);
  assert.doesNotMatch(out2, /added|updated/);
  const doc = JSON.parse(await ccx(['doctor', '--json', '--as', 'claude']));
  assert.equal(doc.hooks.claude.length, 1);
  assert.equal(doc.hooks.codex.length, 1);
  assert.equal(doc.hooks.copilot.length, 0);
});
