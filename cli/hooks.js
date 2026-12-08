// Stop-hook adapters for Claude Code, Codex and Copilot CLI, plus the code that writes
// the hook into each tool's config. The waiting itself is shared (ccchat.js, hookStop).
//
// Each tool sends a different JSON payload on stdin and reads a decision from stdout.
// The formats below come from each tool's hook reference (checked December 2026):
//
//   Claude Code  https://code.claude.com/docs/en/hooks              (event "Stop")
//     in:  { session_id, transcript_path, cwd, permission_mode, hook_event_name: "Stop",
//            stop_hook_active, last_assistant_message, prompt_id, ... }
//     out: {"decision":"block","reason":"..."}   reason is fed back to Claude, turn continues.
//          Exit 0 with {} (or nothing) lets it stop. Stdout must be only the JSON object.
//          Claude overrides the 9th consecutive block, but the count resets whenever Claude
//          calls a tool, so a woken agent that runs `ccchat` never gets near it.
//   Codex        https://learn.chatgpt.com/docs/hooks (codex-rs/hooks, rust-v0.174.0)
//     in:  { session_id, turn_id, transcript_path, cwd, hook_event_name: "Stop", model,
//            permission_mode, stop_hook_active, last_assistant_message }
//     out: {"decision":"block","reason":"..."}   reason becomes a new user prompt.
//          Unknown output keys make the whole output invalid; {} lets it stop.
//          No built-in cap on consecutive blocks.
//   Copilot CLI  https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-hooks-reference
//     in (agentStop): { sessionId, timestamp, cwd, transcriptPath, stopReason, stop_hook_active }
//     in (Stop, Claude-style files): { hook_event_name, session_id, timestamp, cwd,
//            transcript_path, stop_reason, stop_hook_active }
//     out: {"decision":"block","reason":"..."}   forces another turn with reason as the prompt.
//          Exit 2 does NOT block here. After 8 consecutive blocks the CLI ends the turn anyway.
//          Copilot also runs Stop hooks from a repo's .claude/settings.json, so a Claude hook
//          has to recognise a Copilot payload and step aside (see detectCaller).
//
// The prompt hook (`ccchat hook prompt`) only reports "working" to ccchat when you send the
// agent a prompt, so your phone shows who is busy. It prints nothing: Claude Code and Codex add
// a prompt hook's stdout to the prompt. Events: Claude Code and Codex "UserPromptSubmit" (stdin
// has session_id and cwd), Copilot CLI "userPromptSubmitted" (sessionId, timestamp, cwd).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const HOOK_AGENTS = ['claude', 'codex', 'copilot'];
export const DEFAULT_WAIT_SECONDS = 600;
export const HOOK_TIMEOUT_MARGIN = 60;
export const PROMPT_HOOK_TIMEOUT = 15;
export const HOOK_KINDS = ['stop', 'prompt'];
const HOOK_EVENTS = {
  stop: { claude: 'Stop', codex: 'Stop', copilot: 'agentStop' },
  prompt: { claude: 'UserPromptSubmit', codex: 'UserPromptSubmit', copilot: 'userPromptSubmitted' },
};
export const hookEvent = (agent, kind = 'stop') => HOOK_EVENTS[kind][agent];

const str = (v) => (typeof v === 'string' && v ? v : null);
const bool = (v) => v === true || v === 'true';

/** Did a Copilot CLI send this payload? (timestamp / stop_reason exist only in Copilot's.) */
export function looksLikeCopilot(input) {
  return input && ('timestamp' in input || 'stop_reason' in input || 'stopReason' in input || 'sessionId' in input);
}

export const ADAPTERS = {
  claude: {
    parse: (input) => ({
      sessionId: str(input.session_id),
      cwd: str(input.cwd),
      stopHookActive: bool(input.stop_hook_active),
      event: str(input.hook_event_name),
    }),
    // Copilot reads Stop hooks from .claude/settings.json too; that run is Copilot's, not ours.
    foreign: (input) => (looksLikeCopilot(input) ? 'copilot' : null),
    blockCap: null,
    block: (reason) => JSON.stringify({ decision: 'block', reason }),
    allow: () => '{}',
  },
  codex: {
    parse: (input) => ({
      sessionId: str(input.session_id),
      cwd: str(input.cwd),
      stopHookActive: bool(input.stop_hook_active),
      event: str(input.hook_event_name),
    }),
    foreign: (input) => (looksLikeCopilot(input) ? 'copilot' : null),
    blockCap: null,
    // Only documented keys: Codex rejects output with unknown fields.
    block: (reason) => JSON.stringify({ decision: 'block', reason }),
    allow: () => '{}',
  },
  copilot: {
    // agentStop is camelCase except stop_hook_active; the Claude-style "Stop" form is snake_case.
    parse: (input) => ({
      sessionId: str(input.sessionId) || str(input.session_id),
      cwd: str(input.cwd),
      stopHookActive: bool(input.stop_hook_active ?? input.stopHookActive),
      event: str(input.hook_event_name) || 'agentStop',
    }),
    foreign: () => null,
    blockCap: 8,
    block: (reason) => JSON.stringify({ decision: 'block', reason }),
    allow: () => '{}',
  },
};

export function adapterFor(agent) {
  const a = ADAPTERS[agent];
  if (!a) throw new Error(`--agent must be one of ${HOOK_AGENTS.join(', ')}`);
  return a;
}

/** Parse raw stdin. Bad or empty input is not fatal: the hook still runs in the process cwd. */
export function parseHookInput(raw) {
  const text = String(raw || '').trim();
  if (!text) return {};
  try {
    const v = JSON.parse(text);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

// ------------------------------------------------------------------ install

export const hookCommand = (agent, kind = 'stop') => `ccchat hook ${kind} --agent ${agent}`;
const OUR_COMMAND = {
  stop: /\bccchat(\.js|\.cmd|\.ps1)?["']?\s+hook\s+stop\b/,
  prompt: /\bccchat(\.js|\.cmd|\.ps1)?["']?\s+hook\s+prompt\b/,
};
const isOurCommand = (s, kind = 'stop') => typeof s === 'string' && OUR_COMMAND[kind].test(s);

/** Where each tool reads hooks from. `base` is the repo root (or home with global). */
export function hookTargets(agent, { global = false, base = process.cwd(), env = process.env } = {}) {
  const home = os.homedir();
  switch (agent) {
    case 'claude':
      return global ? path.join(home, '.claude', 'settings.json') : path.join(base, '.claude', 'settings.json');
    case 'codex':
      return global ? path.join(env.CODEX_HOME || path.join(home, '.codex'), 'hooks.json') : path.join(base, '.codex', 'hooks.json');
    case 'copilot':
      return global ? path.join(env.COPILOT_HOME || path.join(home, '.copilot'), 'hooks', 'ccchat.json') : path.join(base, '.github', 'hooks', 'ccchat.json');
  }
  throw new Error(`unknown agent ${agent}`);
}

/** The hook entry each tool expects. */
export function hookEntry(agent, waitSeconds = DEFAULT_WAIT_SECONDS, kind = 'stop') {
  const prompt = kind === 'prompt';
  const timeout = prompt ? PROMPT_HOOK_TIMEOUT : Number(waitSeconds) + HOOK_TIMEOUT_MARGIN;
  const command = hookCommand(agent, kind) + (!prompt && Number(waitSeconds) !== DEFAULT_WAIT_SECONDS ? ` --timeout ${Number(waitSeconds)}` : '');
  if (agent === 'copilot') return { type: 'command', bash: command, powershell: command, timeoutSec: timeout };
  return { type: 'command', command, timeout };
}

const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Merge our stop (or prompt) hook into an existing config object. Never removes or reorders
 * anything that isn't ours. Returns { config, action: 'added' | 'updated' | 'unchanged' | 'removed' | 'absent' }.
 */
export function mergeHookConfig(agent, existing, { waitSeconds = DEFAULT_WAIT_SECONDS, remove = false, kind = 'stop' } = {}) {
  const config = structuredClone(existing && typeof existing === 'object' ? existing : {});
  const entry = hookEntry(agent, waitSeconds, kind);
  const event = hookEvent(agent, kind);
  const ours = (s) => isOurCommand(s, kind);
  if (agent === 'copilot' && config.version === undefined && !remove) config.version = 1;
  if (config.hooks !== undefined && (typeof config.hooks !== 'object' || Array.isArray(config.hooks))) {
    throw new Error('"hooks" is not an object; not touching it');
  }
  config.hooks ||= {};
  const list = config.hooks[event] || [];
  if (!Array.isArray(list)) throw new Error(`"hooks.${event}" is not a list; not touching it`);

  // Find our existing entry: Claude/Codex nest handlers in matcher groups; Copilot is flat.
  const commandsOf = (h) => [h?.command, h?.bash, h?.powershell];
  let found = null;
  for (let gi = 0; gi < list.length && !found; gi++) {
    const g = list[gi];
    if (Array.isArray(g?.hooks)) {
      const hi = g.hooks.findIndex((h) => commandsOf(h).some(ours));
      if (hi >= 0) found = { gi, hi };
    } else if (commandsOf(g).some(ours)) found = { gi, hi: null };
  }

  if (remove) {
    if (!found) return { config: existing ?? {}, action: 'absent', event };
    if (found.hi === null) list.splice(found.gi, 1);
    else {
      list[found.gi].hooks.splice(found.hi, 1);
      if (!list[found.gi].hooks.length) list.splice(found.gi, 1);
    }
    if (list.length) config.hooks[event] = list;
    else delete config.hooks[event];
    if (!Object.keys(config.hooks).length) delete config.hooks;
    return { config, action: 'removed', event };
  }

  if (found) {
    const cur = found.hi === null ? list[found.gi] : list[found.gi].hooks[found.hi];
    // keep any extra fields the user added (statusMessage, cwd, env...), refresh ours
    const next = { ...cur, ...entry };
    if (sameJson(cur, next)) return { config: existing, action: 'unchanged', event };
    if (found.hi === null) list[found.gi] = next;
    else list[found.gi].hooks[found.hi] = next;
    config.hooks[event] = list;
    return { config, action: 'updated', event };
  }
  list.push(agent === 'copilot' ? entry : { hooks: [entry] });
  config.hooks[event] = list;
  return { config, action: 'added', event };
}

/** Read a JSON config file. Missing -> {}. Unparseable -> throws (we never overwrite what we can't read). */
export function readJsonConfig(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return {};
    throw err;
  }
  if (!text.trim()) return {};
  try {
    return JSON.parse(text.replace(/^﻿/, ''));
  } catch (err) {
    throw new Error(`${file} is not plain JSON (${err.message}); add the hook by hand`);
  }
}

/** Install (or remove) one hook (stop or prompt) for one agent. Writes only when something changed. */
export function installHook(agent, { global = false, base, waitSeconds = DEFAULT_WAIT_SECONDS, remove = false, dryRun = false, env, kind = 'stop' } = {}) {
  const file = hookTargets(agent, { global, base, env });
  const before = readJsonConfig(file);
  const { config, action, event } = mergeHookConfig(agent, before, { waitSeconds, remove, kind });
  if (action === 'removed' && agent === 'copilot' && !config.hooks) {
    // the whole file was ours
    if (!dryRun) fs.rmSync(file, { force: true });
    return { agent, kind, file, action, event, deletedFile: true };
  }
  if ((action === 'added' || action === 'updated' || action === 'removed') && !dryRun) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(config, null, 2) + '\n');
  }
  return { agent, kind, file, action, event, entry: hookEntry(agent, waitSeconds, kind) };
}

/** Is the hook installed for this agent? Checks the repo file and the global one. */
export function hookStatus(agent, { base, env, kind = 'stop' } = {}) {
  const where = [];
  for (const global of [false, true]) {
    const file = hookTargets(agent, { global, base, env });
    let cfg;
    try {
      cfg = readJsonConfig(file);
    } catch (err) {
      where.push({ file, global, error: err.message });
      continue;
    }
    const list = cfg?.hooks?.[hookEvent(agent, kind)];
    if (!Array.isArray(list)) continue;
    for (const g of list) {
      const handlers = Array.isArray(g?.hooks) ? g.hooks : [g];
      const h = handlers.find((x) => [x?.command, x?.bash, x?.powershell].some((s) => isOurCommand(s, kind)));
      if (h) where.push({ file, global, timeout: h.timeout ?? h.timeoutSec ?? null });
    }
  }
  return where;
}
