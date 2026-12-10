import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { repoFromRemote, parseArgs } from '../cli/ccchat.js';
import { makeEvent, newAttachmentId, newMessageId } from '../web/model.js';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'ccchat.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ccchat-test-'));
const homeA = path.join(tmp, 'a');
const homeB = path.join(tmp, 'b');
const homeServer = path.join(tmp, 'server');
const run = promisify(execFile);
// Run without agent auto-detection so tests behave the same inside Claude Code.
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDECODE|AI_AGENT|CCCHAT_)/.test(k)));

async function cc(home, args, { ok = true } = {}) {
  try {
    const r = await run(process.execPath, [BIN, ...args, '--project', 'acme/app'], { env: { ...baseEnv, CCCHAT_HOME: home, NO_COLOR: '1' }, cwd: tmp });
    return { code: 0, out: r.stdout, err: r.stderr };
  } catch (e) {
    if (ok) throw new Error(`ccchat ${args.join(' ')} failed (${e.code}): ${e.stderr}`);
    return { code: e.code, out: e.stdout, err: e.stderr };
  }
}
const json = async (home, args) => JSON.parse((await cc(home, [...args, '--json'])).out);

let server;
const PORT = 7000 + Math.floor(Math.random() * 900);

before(async () => {
  server = spawn(process.execPath, [BIN, 'serve', '--port', String(PORT)], { env: { ...baseEnv, CCCHAT_HOME: homeServer }, stdio: 'pipe' });
  await new Promise((resolve, reject) => {
    server.stdout.on('data', (d) => d.toString().includes('web UI') && resolve());
    server.on('exit', (c) => reject(new Error(`server exited ${c}`)));
  });
});
after(async () => {
  // Wait for the server to exit: on Windows its open database blocks the cleanup otherwise.
  if (server && server.exitCode === null) {
    const exited = new Promise((r) => server.once('exit', r));
    server.kill();
    await exited;
  }
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('arg parsing and repo detection', () => {
  const { pos, flags } = parseArgs(['ask', 'hi', 'there', '--to', 'me,codex', '-f', 'a.md', '-f', 'b.md', '--blocking', '--priority=high']);
  assert.deepEqual(pos, ['ask', 'hi', 'there']);
  assert.deepEqual(flags.file, ['a.md', 'b.md']);
  assert.deepEqual(flags.to, ['me,codex']);
  assert.equal(flags.blocking, true);
  assert.equal(flags.priority, 'high');
  assert.equal(repoFromRemote('git@github.com:acme/app.git'), 'acme/app');
  assert.equal(repoFromRemote('https://github.com/acme/app'), 'acme/app');
  assert.equal(repoFromRemote('ssh://git@host:22/acme/app.git/'), 'acme/app');
});

test('requires an identity', async () => {
  const r = await cc(homeA, ['question', 'who am i'], { ok: false });
  assert.equal(r.code, 1);
  assert.match(r.err, /--as/);
});

test('full local flow: ask, reply, inbox, decide, dependencies', async () => {
  const plan = path.join(tmp, 'plan.md');
  fs.writeFileSync(plan, '# Plan\n- one\n');
  const d = (await json(homeA, ['decision', 'Pick a DB', '--as', 'claude', '--option', 'SQLite', '--option', 'Postgres', '-f', plan, '--blocking'])).item;
  assert.match(d.id, /^D-/);
  assert.deepEqual(d.waiting_on, ['me']);
  assert.equal(d.attachments[0].name, 'plan.md');

  const t = (await json(homeA, ['task', 'Wire the DB', '--as', 'me', '--to', 'codex', '--depends-on', d.id])).item;
  assert.equal(t.is_blocked, true);

  const inbox = await json(homeA, ['inbox', '--as', 'me']);
  assert.deepEqual(inbox.waiting_on_you.map((i) => i.id), [d.id]);
  // second read: nothing new
  assert.equal((await json(homeA, ['inbox', '--as', 'me'])).new_activity.length, 0);

  await cc(homeA, ['reply', d.id, '-m', 'What about backups?', '--as', 'me']);
  const cl = await json(homeA, ['inbox', '--as', 'claude']);
  assert.equal(cl.waiting_on_you[0].id, d.id);
  assert.equal(cl.new_activity[0].events[0].data.body, 'What about backups?');

  const r = await json(homeA, ['resolve', d.id.toLowerCase(), '--option', '1', '-m', 'simpler', '--as', 'me']);
  assert.equal(r.item.status, 'resolved');
  assert.equal(r.item.chosen_option, 'SQLite');

  // codex hears that its task was unblocked
  const cx = await json(homeA, ['inbox', '--as', 'codex']);
  const forTask = cx.new_activity.find((a) => a.item.id === t.id);
  assert.ok(forTask.events.some((e) => e.type === 'item.update' && e.data.set.status === 'resolved'));
  assert.equal(forTask.item.is_blocked, false);

  const shown = (await cc(homeA, ['show', d.id, '--files'])).out;
  assert.match(shown, /# Plan/);
  assert.match(shown, /Decided by me/);
});

test('cycles are rejected', async () => {
  const a = (await json(homeA, ['task', 'A', '--as', 'me', '--to', 'codex'])).item.id;
  const b = (await json(homeA, ['task', 'B', '--as', 'me', '--to', 'codex', '--depends-on', a])).item.id;
  const r = await cc(homeA, ['link', a, '--depends-on', b, '--as', 'me'], { ok: false });
  assert.match(r.err, /cycle/);
});

test('wait returns on reply and times out with exit 2', async () => {
  const q = (await json(homeA, ['question', 'Ready?', '--as', 'codex'])).item.id;
  const timeout = await cc(homeA, ['wait', q, '--as', 'codex', '--timeout', '1', '--interval', '1'], { ok: false });
  assert.equal(timeout.code, 2);
  const waiting = cc(homeA, ['wait', q, '--as', 'codex', '--timeout', '20', '--interval', '1']);
  await new Promise((r) => setTimeout(r, 600));
  await cc(homeA, ['reply', q, '-m', 'yes go', '--as', 'me']);
  const done = await waiting;
  assert.match(done.out, /yes go/);
});

test('two machines sync through a server, attachments included', async () => {
  const remote = `http://127.0.0.1:${PORT}`;
  await cc(homeA, ['config', 'set', 'remote', remote]);
  await cc(homeB, ['config', 'set', 'remote', remote]);
  await cc(homeA, ['sync']);
  const notes = path.join(tmp, 'notes.md');
  fs.writeFileSync(notes, 'shared notes');
  const n = (await json(homeA, ['note', 'Heads up', '--as', 'claude', '--to', 'agents', '-f', notes])).item;
  const listed = await json(homeB, ['list', '--all-projects']);
  assert.ok(listed.items.some((i) => i.id === n.id));
  const content = (await cc(homeB, ['file', n.attachments[0].id])).out;
  assert.equal(content, 'shared notes');
  await cc(homeB, ['reply', n.id, '-m', 'ack from B', '--as', 'copilot']);
  const shown = await json(homeA, ['show', n.id]);
  assert.equal(shown.messages.at(-1).body, 'ack from B');
});

test('a screenshot sent from the web UI reaches the agent as a picture it can open', async () => {
  const remote = `http://127.0.0.1:${PORT}`;
  const q = (await json(homeA, ['question', 'Does the lawn edge look right?', '--as', 'claude'])).item.id;
  await cc(homeA, ['sync']);
  // what the web UI does when you paste a screenshot and send it with a line of text
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  const aid = newAttachmentId();
  const mid = newMessageId();
  const name = 'screenshot-2026-12-09-171200.png';
  const put = await fetch(`${remote}/api/attachments/${aid}?${new URLSearchParams({ item_id: q, name, mime: 'image/png' })}`, { method: 'PUT', body: png });
  assert.equal(put.status, 200);
  const ts = Date.now();
  const events = [
    makeEvent('me', 'message.add', { id: mid, item_id: q, body: 'This yellow dashed line should not be there', attachments: [aid] }, ts),
    makeEvent('me', 'attachment.add', { id: aid, item_id: q, message_id: mid, name, mime: 'image/png', size: png.length }, ts + 1),
  ];
  const posted = await fetch(`${remote}/api/events`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ events }) });
  assert.equal(posted.status, 200);

  // The news names the picture once, with the message, and says how to see it.
  const inboxJson = await json(homeA, ['inbox', '--as', 'claude', '--peek']);
  const news = (await cc(homeA, ['inbox', '--as', 'claude'])).out;
  assert.match(news, /This yellow dashed line/);
  assert.match(news, new RegExp(`Image 1 is attached\\. Look at it before you answer: ccchat show ${q}`));
  assert.doesNotMatch(news, /me attached/);
  assert.ok(!inboxJson.new_activity.flatMap((a) => a.events).some((e) => e.type === 'attachment.add'));

  // show saves it on this machine and prints the path, under the message it came with
  const shown = (await cc(homeA, ['show', q])).out;
  const file = shown.match(/Image 1: (.+)$/m)?.[1];
  assert.ok(file, shown);
  assert.deepEqual(fs.readFileSync(file), png);
  assert.ok(shown.indexOf('This yellow dashed line') < shown.indexOf('Image 1: '));
  assert.equal((await json(homeA, ['show', q])).images[aid], file);
  // and `ccchat file` gives the path for a picture instead of printing its bytes
  assert.equal((await cc(homeA, ['file', aid])).out.trim(), file);
});

test('agents label what they send and say which file they mean', async () => {
  const dir = path.join(tmp, 'media');
  fs.mkdirSync(dir, { recursive: true });
  for (const f of ['before.png', 'after.png', 'click.mp3', 'flicker.mp4', 'notes.md']) fs.writeFileSync(path.join(dir, f), f);
  const f = (name) => path.join(dir, name);
  const q = (await json(homeA, ['question', 'Which border looks right?', '--as', 'claude', '-m', '[[before.png]] is today, [[after.png]] has the fix.',
    '-f', f('before.png'), '--label', 'Before: dashed line', '-f', f('after.png'), '--caption', 'After the fix'])).item;
  assert.equal(q.body, 'Image 1 is today, Image 2 has the fix.');
  assert.deepEqual(q.attachments.map((a) => [a.name, a.label]), [['before.png', 'Before: dashed line'], ['after.png', 'After the fix']]);

  // a reply numbers on from what the item has; [[A-…]] names any file already there
  const before = q.attachments[0].id;
  const r = await json(homeA, ['reply', q.id, '-m', 'The flicker is in [[flicker.mp4]], with sound in [[click.mp3]]. Compare [[' + before + ']].',
    '-f', f('click.mp3'), '-f', f('flicker.mp4'), '--label', 'Flicker on load', '-f', f('notes.md'), '--as', 'claude']);
  assert.deepEqual(r.files.map((x) => [x.ref, x.label]), [['Audio 1', null], ['Video 1', 'Flicker on load'], [null, null]]);
  const shown = await json(homeA, ['show', q.id]);
  assert.equal(shown.messages.at(-1).body, 'The flicker is in Video 1, with sound in Audio 1. Compare Image 1.');
  assert.ok(fs.existsSync(Object.values(shown.media).find((m) => m.ref === 'Video 1').path));

  // `attach` takes a label after each path
  const at = await json(homeA, ['attach', q.id, f('before.png'), '--label', 'Before, closer', f('after.png'), '--as', 'claude']);
  assert.deepEqual(at.attachments.map((x) => [x.ref, x.label]), [['Image 3', 'Before, closer'], ['Image 4', null]]);

  // the human's news names them and their labels
  const news = (await cc(homeA, ['inbox', '--as', 'me'])).out;
  assert.match(news, /Video 1 A-\w+ flicker\.mp4 "Flicker on load"/);
  assert.match(news, /Refer to them by name/);

  // mistakes are refused before anything is posted
  const typo = await cc(homeA, ['reply', q.id, '-m', 'see [[nope.png]]', '-f', f('after.png'), '--as', 'claude'], { ok: false });
  assert.match(typo.err, /\[\[nope\.png\]\] names no file attached with this message/);
  const stray = await cc(homeA, ['reply', q.id, '-m', 'hi', '--label', 'what?', '--as', 'claude'], { ok: false });
  assert.match(stray.err, /--label goes right after the file it names/);
  assert.equal((await json(homeA, ['show', q.id])).item.attachments.length, 7);
  // [[...]] that isn't a file name is left alone
  await cc(homeA, ['reply', q.id, '-m', 'see [[Main Page]]', '--as', 'claude']);
  assert.equal((await json(homeA, ['show', q.id])).messages.at(-1).body, 'see [[Main Page]]');
});
