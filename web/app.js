import {
  KINDS, HUMAN, AGENTS, CLOSED, PRIORITIES, buildState, makeEvent, newItemId, newMessageId, newAttachmentId,
  byImpact, age, statusLabel, expandTo, parseMentions, agentNames, agentStatus, AGENT_STATE_LABELS,
  ownersOf, plansOf, planStatus, pingEvents, pingInfo, pingsFor, pingProject, pingHint, LOOK_TAG, SHOW_ME_TEXT, LIMITS, mediaKind, mediaByRef, MEDIA_REF_RE, MEDIA_KINDS,
} from './model.js';
import { markdown, esc } from './md.js';
import { Graph } from './graph.js';

// ------------------------------------------------------------------ state

const REPLY_PLACEHOLDER = 'Reply… (markdown, paste or drop screenshots, @codex to send it to just codex, ⌘/Ctrl+Enter to send)';
const $ = (s, el = document) => el.querySelector(s);
const S = {
  events: [],
  ids: new Set(),
  seq: 0,
  st: buildState([]),
  project: localStorage.getItem('project') || '*',
  kind: '',
  q: '',
  selected: null,
  ownAnswer: null, // id of the decision you are writing your own answer for
  side: localStorage.getItem('side') || 'graph',
  showClosed: false,
  showDone: false,
  boardWho: '',
  plan: localStorage.getItem('plan') || '', // graph: only this plan's items
  boardAllKinds: localStorage.getItem('boardAllKinds') === '1',
  token: localStorage.getItem('token') || '',
  me: null,
  drafts: new Map(),
  pendingFiles: [], // files waiting in the reply box
  newFiles: [], // files waiting in the New item dialog
  editing: false,
  files: new Map(), // attachment id -> {url, text, mime}
  seen: JSON.parse(localStorage.getItem('seen') || '{}'),
};

// ------------------------------------------------------------------ api

async function api(path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (S.token) headers.authorization = `Bearer ${S.token}`;
  if (opts.json !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(path, { ...opts, headers, body: opts.json !== undefined ? JSON.stringify(opts.json) : opts.body, credentials: 'same-origin' });
  if (res.status === 401 || res.status === 403) {
    await askToken();
    return api(path, opts);
  }
  if (!res.ok) throw new Error(`${res.status} ${(await res.text()).slice(0, 200)}`);
  return opts.raw ? res : res.json();
}

let tokenPromise = null;
function askToken() {
  tokenPromise ||= new Promise((resolve) => {
    const dlg = $('#tokenDlg');
    dlg.showModal();
    $('#tokenForm').onsubmit = () => {
      S.token = $('#tokenForm').token.value.trim();
      localStorage.setItem('token', S.token);
      tokenPromise = null;
      resolve();
    };
  });
  return tokenPromise;
}

function addEvents(evs) {
  let n = 0;
  for (const e of evs) {
    if (S.ids.has(e.id)) continue;
    S.ids.add(e.id);
    S.events.push(e);
    n++;
  }
  if (n) S.st = buildState(S.events);
  return n;
}

let pulling = null;
async function pull() {
  if (pulling) return pulling;
  pulling = (async () => {
    try {
      for (;;) {
        const r = await api(`/api/events?since=${S.seq}&limit=2000`);
        const n = addEvents(r.events);
        S.seq = Math.max(S.seq, r.last_seq);
        if (n) render();
        if (r.events.length < 2000) break;
      }
      setConn(ws && ws.readyState === 1 ? 'live' : 'poll');
    } catch (err) {
      setConn('down', err.message);
    } finally {
      pulling = null;
    }
  })();
  return pulling;
}

async function post(events) {
  addEvents(events); // optimistic
  render();
  try {
    await api('/api/events', { method: 'POST', json: { events } });
    pull();
  } catch (err) {
    for (const e of events) S.ids.delete(e.id);
    S.events = S.events.filter((e) => !events.includes(e));
    S.st = buildState(S.events);
    render();
    toast(`Not sent: ${err.message}`, true);
    throw err;
  }
}

async function uploadFiles(itemId, messageId, files, ts) {
  const evs = [];
  let i = 0;
  for (const raw of files) {
    const label = (fileLabels.get(raw) || '').trim().slice(0, LIMITS.label);
    const f = await fitImage(raw);
    if (f.size > LIMITS.attachment) throw new Error(`${f.name} is ${fmtSize(f.size)}; the limit is ${fmtSize(LIMITS.attachment)}`);
    const id = newAttachmentId();
    const mime = f.type || 'application/octet-stream';
    const q = new URLSearchParams({ item_id: itemId, name: f.name, mime });
    await api(`/api/attachments/${id}?${q}`, { method: 'PUT', body: f });
    // the picture (or video, or recording) you just sent shows at once, from your own copy
    if (mediaKind(mime)) S.files.set(id, { url: URL.createObjectURL(f), text: null });
    evs.push(makeEvent(HUMAN, 'attachment.add', { id, item_id: itemId, message_id: messageId, name: f.name, mime, size: f.size, ...(label ? { label } : {}) }, ts + ++i));
  }
  return evs;
}

// A screenshot over the size limit (a 4K PNG can be) is re-encoded smaller instead of refused.
async function fitImage(f) {
  if (f.size <= LIMITS.attachment || !/^image\/(png|jpe?g|webp)$/.test(f.type)) return f;
  const img = await createImageBitmap(f);
  for (const scale of [1, 0.75, 0.5, 0.35]) {
    const c = document.createElement('canvas');
    c.width = Math.round(img.width * scale);
    c.height = Math.round(img.height * scale);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    const blob = await new Promise((r) => c.toBlob(r, 'image/webp', 0.9));
    if (blob && blob.size <= LIMITS.attachment) {
      return new File([blob], f.name.replace(/\.\w+$/, '') + (blob.type === 'image/webp' ? '.webp' : '.png'), { type: blob.type });
    }
  }
  return f;
}

// ------------------------------------------------------------------ files waiting to be sent
// Pasted or dropped files wait as previews (a thumbnail for a picture) until you send. Each
// preview has an object URL, released when the file is removed or sent.

const previewUrls = new WeakMap();
function previewUrl(f) {
  let u = previewUrls.get(f);
  if (!u) previewUrls.set(f, (u = URL.createObjectURL(f)));
  return u;
}
function dropPreviews(files) {
  for (const f of files) {
    const u = previewUrls.get(f);
    if (u) URL.revokeObjectURL(u);
    previewUrls.delete(f);
  }
}

// Browsers call a pasted screenshot "image.png": give it a name that says when it was taken.
function namePasted(files) {
  const d = new Date();
  const p = (x) => String(x).padStart(2, '0');
  const stamp = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  return [...files].map((f, n) => {
    if (!f.type.startsWith('image/') || (f.name && !/^image\.\w+$/i.test(f.name))) return f;
    const ext = (f.type.split('/')[1] || 'png').replace('jpeg', 'jpg').replace(/\+.*/, '');
    return new File([f], `screenshot-${stamp}${files.length > 1 ? '-' + (n + 1) : ''}.${ext}`, { type: f.type, lastModified: f.lastModified });
  });
}

// Labels typed under the previews, kept by file until it is sent.
const fileLabels = new WeakMap();

/**
 * Previews of files waiting to be sent. A picture, video or recording shows the name it will get
 * in the item ("Image 4", counting what the item already has), so your text can refer to it, and
 * a box for an optional label. `list` is 'pending' (reply box) or 'new' (New item dialog).
 */
function pendingHtml(files, list, item = null) {
  const attr = list === 'new' ? 'data-unnew' : 'data-unpend';
  const next = {};
  for (const a of item?.attachments || []) if (a.media) next[a.media] = Math.max(next[a.media] || 0, a.n);
  return files.map((f, n) => {
    const x = `<button class="x" ${attr}="${n}" type="button" aria-label="Remove ${esc(f.name)}" title="Remove">×</button>`;
    const kind = mediaKind(f.type);
    if (!kind) return `<span class="dep">📎 ${esc(f.name)} <span class="muted">${fmtSize(f.size)}</span>${x}</span>`;
    next[kind] = (next[kind] || 0) + 1;
    const ref = `${MEDIA_KINDS[kind]} ${next[kind]}`;
    const look = kind === 'image' ? `<img src="${previewUrl(f)}" alt="${esc(f.name)}">` : `<span class="pico">${kind === 'video' ? '🎬' : '🔊'}<span>${esc(f.name)}</span></span>`;
    return `<span class="pend-wrap"><span class="pend" title="${esc(f.name)} · ${fmtSize(f.size)}">${look}<span class="pref">${ref}</span>${x}</span>`
      + `<input class="plabel" data-plabel="${list}:${n}" value="${esc(fileLabels.get(f) || '')}" maxlength="${LIMITS.label}" placeholder="Label (optional)" aria-label="Label for ${ref}" enterkeyhint="done"></span>`;
  }).join('');
}

function addPending(files) {
  if (!files.length) return;
  S.pendingFiles.push(...namePasted(files));
  renderPending();
  $('#reply')?.focus();
}
function clearPending() {
  dropPreviews(S.pendingFiles);
  S.pendingFiles = [];
  renderPending();
}

/** Files in a paste: a copied screenshot has no text, so nothing else should be pasted. */
function pastedFiles(e) {
  const files = [...(e.clipboardData?.files || [])];
  if (files.length && !e.clipboardData.getData('text/plain')) e.preventDefault();
  return files;
}

const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
/** Let `el` take dropped files, outlined while something is dragged over it. */
function dropZone(el, onFiles) {
  let depth = 0;
  el.addEventListener('dragenter', (e) => { if (hasFiles(e)) { depth++; el.classList.add('dropping'); } });
  el.addEventListener('dragleave', (e) => { if (hasFiles(e) && --depth <= 0) { depth = 0; el.classList.remove('dropping'); } });
  el.addEventListener('dragover', (e) => { if (hasFiles(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
  el.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    depth = 0;
    el.classList.remove('dropping');
    onFiles([...e.dataTransfer.files]);
  });
}

let ws = null;
let wsRetry = 1000;
function connectLive() {
  if (S.me?.mode !== 'cloud') return; // local server: polling is plenty
  try {
    ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/ws${S.token ? `?token=${encodeURIComponent(S.token)}` : ''}`);
  } catch {
    return;
  }
  ws.onopen = () => { wsRetry = 1000; setConn('live'); pull(); };
  ws.onmessage = (m) => { if (m.data !== 'pong') pull(); };
  ws.onclose = () => {
    setConn('poll');
    setTimeout(connectLive, (wsRetry = Math.min(wsRetry * 2, 30000)));
  };
}
setInterval(() => { if (!document.hidden) pull(); }, 30000);
setInterval(() => { if (!document.hidden && !(ws && ws.readyState === 1)) pull(); }, 3000);
setInterval(() => { if (ws && ws.readyState === 1) ws.send('ping'); }, 25000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) pull(); });

function setConn(state, msg) {
  const el = $('#conn');
  el.className = `conn ${state}`;
  el.title = { live: 'live', poll: 'connected (polling)', down: `offline: ${msg || ''}` }[state] || state;
}

let toastTimer;
function toast(msg, err = false) {
  let el = $('.toast');
  if (!el) { el = document.createElement('div'); document.body.append(el); }
  el.className = `toast${err ? ' err' : ''}`;
  el.textContent = msg;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.remove(), err ? 6000 : 2500);
}

// ------------------------------------------------------------------ helpers

const initials = (a) => ({ me: 'me', claude: 'CL', codex: 'CX', copilot: 'CP' })[a] || a.slice(0, 2);
const av = (a, lg) => `<span class="av ${esc(a)}${lg ? ' lg' : ''}" title="${esc(a)}">${esc(initials(a))}</span>`;
const kindTag = (k) => `<span class="kind ${k}">${KINDS[k].label}</span>`;
const visible = () => [...S.st.items.values()].filter((i) => S.project === '*' || i.project === S.project);
const needsMe = (i) => !i.closed && i.waiting_on.includes(HUMAN);
const isUnread = (i) => i.last_speaker !== HUMAN && (S.seen[i.id] || 0) < i.last_activity;
function markSeen(i) {
  if (!isUnread(i)) return;
  S.seen[i.id] = i.last_activity;
  localStorage.setItem('seen', JSON.stringify(S.seen));
}
function statusClass(i) {
  if (i.status === 'resolved') return 'done';
  if (i.status === 'cancelled') return 'cancelled';
  if (i.is_blocked) return 'blocked';
  if (i.status === 'in_progress') return 'progress';
  return 'open';
}
const fmtSize = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);

function select(id, { view = true } = {}) {
  S.selected = id;
  S.editing = false;
  if (id && location.hash !== `#/item/${id}`) history.replaceState(null, '', `#/item/${id}`);
  if (id && view && matchMedia('(max-width: 760px)').matches) setView('thread');
  else if (id && view && matchMedia('(max-width: 1100px)').matches && document.body.dataset.view !== 'inbox') setView('thread');
  render();
  scrollThread(true);
}

/** The element that scrolls the thread: the body on desktop, the whole pane on phones. */
function threadScroller() {
  return matchMedia('(max-width: 760px)').matches ? $('#thread') : $('#tBody');
}
let stickBottom = true;
let seenHeight = 0; // the thread's height when we last scrolled it or saw it scroll
let readerScrolledAt = 0; // the last wheel, touch or scroll key: scrolling that is the reader's
function scrollThread(force) {
  const el = threadScroller();
  if (el && (force || stickBottom)) el.scrollTop = el.scrollHeight;
  if (el) seenHeight = el.scrollHeight;
}
const byReader = () => { readerScrolledAt = performance.now(); };
for (const type of ['wheel', 'touchmove', 'mousedown']) document.addEventListener(type, byReader, { capture: true, passive: true });
document.addEventListener('keydown', (e) => {
  if (['PageUp', 'PageDown', 'ArrowUp', 'ArrowDown', 'Home', 'End', ' '].includes(e.key) && !e.target.closest?.('input, textarea, select')) byReader();
}, true);
document.addEventListener('scroll', (e) => {
  const el = threadScroller();
  if (e.target !== el) return;
  // A scroll that comes with a new height, and not from the reader's wheel, finger or keys, is
  // the thread changing under them (a picture taking its height, a re-render): keep following
  // the bottom if they were.
  const grew = el.scrollHeight !== seenHeight;
  seenHeight = el.scrollHeight;
  if (grew && stickBottom && performance.now() - readerScrolledAt > 600) return scrollThread(true);
  stickBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
}, true);

const SIDE_VIEWS = ['graph', 'tasks', 'agents'];
function setView(v) {
  document.body.dataset.view = v;
  if (SIDE_VIEWS.includes(v)) { S.side = v; localStorage.setItem('side', v); }
  render();
}

// ------------------------------------------------------------------ render

function render() {
  renderTop();
  renderStrip();
  renderList();
  renderThread();
  renderSide();
}

function renderTop() {
  const sel = $('#project');
  const projects = S.st.projects;
  const counts = Object.fromEntries(projects.map((p) => [p, [...S.st.items.values()].filter((i) => i.project === p && needsMe(i)).length]));
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  const html = [`<option value="*">All projects${total ? ` (${total})` : ''}</option>`, ...projects.map((p) => `<option value="${esc(p)}">${esc(p)}${counts[p] ? ` (${counts[p]})` : ''}</option>`)].join('');
  if (sel.innerHTML !== html) sel.innerHTML = html;
  if (S.project !== '*' && !projects.includes(S.project) && projects.length) S.project = '*';
  sel.value = S.project;
  const mine = visible().filter(needsMe).length;
  const badge = $('#tabBadge');
  badge.textContent = mine;
  badge.classList.toggle('hidden', !mine);
  document.title = total ? `(${total}) ccchat` : 'ccchat';
  $('#projectList').innerHTML = projects.map((p) => `<option value="${esc(p)}">`).join('');
  document.querySelectorAll('#tabbar button').forEach((b) => b.classList.toggle('on', b.dataset.view === document.body.dataset.view));
}

function card(i) {
  const to = expandTo(i.to, i.from, S.st.actors);
  const pills = [];
  if (i.priority === 'urgent' || i.priority === 'high') pills.push(`<span class="pill hi">${i.priority}</span>`);
  if (i.blocking && !i.closed) pills.push(`<span class="pill warn">blocking ${esc(i.from)}</span>`);
  if (i.unblocks && !i.closed) pills.push(`<span class="pill impact" title="open items waiting on this">unblocks ${i.unblocks}</span>`);
  if (i.is_blocked && !i.is_plan) pills.push(`<span class="pill warn">blocked by ${i.blocked_by.map(esc).join(', ')}</span>`);
  pills.push(planPill(i));
  if (i.is_ping) pills.push(pingPill(i));
  if (i.tags.includes(LOOK_TAG) && !i.closed) pills.push(`<span class="pill look" title="A choice about how something looks: pictures attached">🖼 look</span>`);
  if (i.commit && i.status === 'resolved') pills.push(commitPill(i.commit));
  const talk = i.messages.filter((m) => !m.progress).length;
  if (talk) pills.push(`<span class="pill">${talk} 💬</span>`);
  if (i.attachments.length) pills.push(`<span class="pill">${i.attachments.length} 📎</span>`);
  if (S.project === '*') pills.push(`<span class="pill proj">${esc(i.project)}</span>`);
  return `<button class="card${i.id === S.selected ? ' sel' : ''}${needsMe(i) ? ' you' : ''}${i.closed ? ' closed' : ''}" data-id="${i.id}" type="button">
    <div class="r1">${isUnread(i) ? '<span class="unread"></span>' : ''}${kindTag(i.kind)}<span class="id">${i.id}</span>${i.closed ? `<span>· ${statusLabel(i)}</span>` : ''}<span class="age">${age(i.last_activity)}</span></div>
    <div class="title">${esc(i.title)}</div>
    ${i.progress && !i.closed ? `<div class="prog">▸ ${esc(i.progress.text)} <span class="muted">· ${esc(i.progress.by)} ${age(i.progress.ts)} ago</span></div>` : ''}
    <div class="r3">${av(i.from)}<span class="arrow">→</span>${to.map((a) => av(a)).join('')}${pills.join('')}</div>
  </button>`;
}

function matches(i) {
  if (S.kind && i.kind !== S.kind) return false;
  if (!S.q) return true;
  const q = S.q.toLowerCase();
  return i.id.toLowerCase().includes(q) || i.title.toLowerCase().includes(q) || i.body.toLowerCase().includes(q) || i.messages.some((m) => m.body.toLowerCase().includes(q));
}

function renderList() {
  const chips = [['', 'All'], ...Object.entries(KINDS).map(([k, v]) => [k, v.label + 's'])];
  const ch = chips.map(([k, l]) => `<button class="chip${S.kind === k ? ' on' : ''}" data-kind="${k}" type="button">${l}</button>`).join('');
  if ($('#kindChips').innerHTML !== ch) $('#kindChips').innerHTML = ch;
  const items = visible().filter(matches);
  const open = items.filter((i) => !i.closed);
  const you = open.filter(needsMe).sort(byImpact);
  // A plan's goal waits on its steps by design: it isn't "blocked" the way a stuck item is.
  const stuck = (i) => i.is_blocked && !i.is_plan;
  const blocked = open.filter((i) => !needsMe(i) && stuck(i)).sort(byImpact);
  const rest = open.filter((i) => !needsMe(i) && !stuck(i)).sort((a, b) => b.last_activity - a.last_activity);
  const done = items.filter((i) => i.closed).sort((a, b) => (b.resolved_at || 0) - (a.resolved_at || 0));
  const sec = (title, list, cls = '', extra = '') =>
    `<div class="section ${cls}">${title}<span class="count">${list.length}</span>${extra}</div>${list.map(card).join('')}`;
  let html = '';
  html += sec('Needs you', you, 'you') + (you.length ? '' : '<div class="empty" style="padding:10px 20px">Nothing waiting on you 🎉</div>');
  if (blocked.length) html += sec('Blocked', blocked);
  if (rest.length) html += sec('With agents', rest);
  html += `<div class="section">Done<span class="count">${done.length}</span><button type="button" id="toggleDone">${S.showDone ? 'hide' : 'show'}</button></div>`;
  if (S.showDone) html += done.slice(0, 60).map(card).join('');
  if (!S.st.items.size) html = `<div class="empty">No conversations yet.<br><br>Agents start them with<br><code>ccchat question "…" --as codex</code><br><br>or tap <b>+ New</b>.</div>`;
  const body = $('#listBody');
  const st = body.scrollTop;
  body.innerHTML = html;
  body.scrollTop = st;
}

function ensureThreadShell() {
  const t = $('#thread');
  if ($('#tHead', t)) return;
  t.innerHTML = `<div class="head" id="tHead"></div><div class="scroll" id="tBody"></div>
  <div class="composer" id="tComposer">
    <div class="pending-files" id="pendingFiles" hidden></div>
    <div class="mention-row" id="mentionRow"></div>
    <textarea id="reply" rows="1" placeholder="${REPLY_PLACEHOLDER}"></textarea>
    <div class="row">
      <button class="btn small" type="button" id="attachBtn" title="Attach files or screenshots (you can also paste or drop them here)" aria-label="Attach files">📎</button>
      <input type="file" id="fileInput" multiple hidden>
      <span class="waiting grow" id="waitingNote"></span>
      <button class="btn small ok" type="button" id="sendResolve"></button>
      <button class="btn small primary" type="button" id="send">Send</button>
    </div>
  </div>`;
  const ta = $('#reply');
  ta.addEventListener('input', () => {
    ta.style.height = 'auto';
    ta.style.height = Math.min(ta.scrollHeight, innerHeight * 0.4) + 'px';
    S.drafts.set(S.selected, ta.value);
    renderMentionRow();
  });
  ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); sendReply(false); } });
  ta.addEventListener('paste', (e) => addPending(pastedFiles(e)));
  $('#send').onclick = () => sendReply(false);
  $('#sendResolve').onclick = () => sendReply(true);
  $('#attachBtn').onclick = () => $('#fileInput').click();
  $('#fileInput').onchange = (e) => { addPending([...e.target.files]); e.target.value = ''; };
}

function renderPending() {
  const el = $('#pendingFiles');
  if (!el) return;
  el.innerHTML = pendingHtml(S.pendingFiles, 'pending', S.st.items.get(S.selected));
  el.hidden = !S.pendingFiles.length;
  scrollThread(false); // the previews take room from the thread: keep its last message in view
}

// @mentions: tap a name to address the reply to just them (tap again to take it out).
function mentionables() {
  return [...new Set([...AGENTS, ...S.st.actors.filter((a) => a !== HUMAN)])];
}
function renderMentionRow() {
  const row = $('#mentionRow');
  if (!row) return;
  const draft = $('#reply').value;
  const on = parseMentions(draft, S.st.actors);
  const who = expandTo(on, HUMAN, S.st.actors);
  row.innerHTML = mentionables().map((a) => `<button type="button" class="chip mention-chip${on.includes(a) ? ' on' : ''}" data-mention="${esc(a)}">@${esc(a)}</button>`).join('')
    + `<span class="muted mention-hint">${who.length ? `only ${who.map(esc).join(', ')} will get this` : ''}</span>`;
}
function toggleMention(name) {
  const ta = $('#reply');
  const re = new RegExp(`(^|\\s)@${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w.-])\\s?`, 'i');
  ta.value = re.test(ta.value) ? ta.value.replace(re, '$1').replace(/^\s+/, '') : `@${name} ${ta.value}`;
  S.drafts.set(S.selected, ta.value);
  renderMentionRow();
  ta.focus();
}

let lastThread = null;
function renderThread() {
  const t = $('#thread');
  const i = S.selected && S.st.items.get(S.selected);
  if (!i) {
    lastThread = null;
    t.innerHTML = `<div class="empty" style="margin:auto">${S.st.items.size ? 'Pick a conversation.' : ''}</div>`;
    return;
  }
  ensureThreadShell();
  markSeen(i);
  const st = S.st;
  const to = expandTo(i.to, i.from, st.actors);
  const k = KINDS[i.kind];
  const ref = (id) => { const x = st.items.get(id); return `<a class="dep ${x.closed ? 'done' : 'open'}" href="#/item/${id}" title="${esc(x.title)}">${id}</a>`; };
  const actions = [];
  if (!i.closed) {
    if (i.kind === 'task' && i.status !== 'in_progress') actions.push(`<button class="btn small" data-act="start" type="button">▶ Start</button>`);
    if (!i.options.length) actions.push(`<button class="btn small ok" data-act="resolve" type="button">✓ ${k.verb === 'Acknowledge' ? 'Acknowledge' : 'Mark ' + k.done.toLowerCase()}</button>`);
    // a choice you'd rather see than read about: ask for pictures of each option
    if ((i.kind === 'decision' || i.kind === 'question') && needsMe(i) && i.from !== HUMAN) actions.push(`<button class="btn small" data-act="showme" type="button" title="Ask ${esc(i.from)} for a screenshot or mockup of each option">🖼 Show me first</button>`);
    actions.push(`<button class="btn small danger" data-act="cancel" type="button">Cancel</button>`);
  } else actions.push(`<button class="btn small" data-act="reopen" type="button">↺ Reopen</button>`);
  actions.push(`<button class="btn small" data-act="edit" type="button">${S.editing ? 'Done editing' : '✎ Edit'}</button>`);

  $('#tHead').innerHTML = `
    <div class="row"><button class="back" data-act="back" type="button">‹ Back</button>${kindTag(i.kind)}<span class="muted" style="font-family:var(--mono);font-size:12px">${i.id}</span>${i.is_plan && !i.closed ? '' : `<span class="status ${statusClass(i)}">${statusLabel(i)}</span>`}${i.priority !== 'normal' ? `<span class="pill ${i.priority === 'low' ? '' : 'hi'}">${i.priority}</span>` : ''}${i.unblocks && !i.closed ? `<span class="pill impact">unblocks ${i.unblocks}</span>` : ''}${planPill(i, true)}</div>
    <h1>${esc(i.title)}</h1>
    <div class="meta">${av(i.from)} <b>${esc(i.from)}</b> → ${to.map((a) => av(a) + ' ' + esc(a)).join(', ') || '—'} · <span class="pill proj">${esc(i.project)}${i.branch ? ' @ ' + esc(i.branch) : ''}</span> · ${age(i.created_at)} ago</div>
    ${i.depends_on.length || i.dependents.length ? `<div class="deps">${i.depends_on.length ? `<span class="muted">Needs</span> ${i.depends_on.map((d) => ref(d) + (S.editing ? `<button class="x" data-undep="${d}" type="button" title="remove">×</button>` : '')).join(' ')}` : ''}${i.dependents.length ? `<span class="muted" style="margin-left:6px">Unblocks</span> ${i.dependents.map(ref).join(' ')}` : ''}</div>` : ''}
    ${i.commit ? `<div class="commitline">${i.status === 'resolved' ? '<span class="pill commit ok">✓ ready to merge</span>' : ''}<code>${esc(i.commit.sha.slice(0, 9))}</code>${i.commit.branch ? ` on <b>${esc(i.commit.branch)}</b>` : ''}${i.commit.subject ? ` <span class="muted">· ${esc(i.commit.subject)}</span>` : ''}</div>` : ''}
    ${i.progress && !i.closed ? `<div class="prog">▸ ${esc(i.progress.text)} <span class="muted">· ${esc(i.progress.by)} ${age(i.progress.ts)} ago</span></div>` : ''}
    <div class="actions">${actions.join('')}</div>
    ${S.editing ? editPanel(i) : ''}`;

  const parts = [];
  const bodyFiles = i.attachments.filter((a) => !a.message_id || !st.messages.has(a.message_id));
  parts.push(bubble(i.from, i.created_at, i.body || '*(no details)*', bodyFiles, true, i.kind));
  if (i.is_plan) parts.push(planPanel(i));
  if (i.options.length) {
    const own = !i.closed && S.ownAnswer === i.id;
    const custom = i.closed && i.status === 'resolved' && !i.options.includes(i.chosen_option) && i.resolution;
    parts.push(`<div class="options"><div class="lbl">${i.closed ? 'Options' : 'Choose an option'}</div>${i.options.map((o, n) => `<button class="opt${i.chosen_option === o ? ' chosen' : ''}" data-opt="${n}" type="button" ${i.closed ? 'disabled' : ''}><span class="n">${n + 1}</span><span>${esc(o)}</span></button>`).join('')}${
      !i.closed
        ? `<button class="opt own${own ? ' active' : ''}" data-own type="button" aria-pressed="${own}"><span class="n">✎</span><span>${own ? 'Type your decision below, then tap <b>Decide</b>' : 'Something else: write your own answer'}</span></button>`
        : custom ? `<button class="opt own chosen" type="button" disabled><span class="n">✎</span><span>${esc(i.resolution)}</span></button>` : ''
    }${!i.closed && !own ? '<div class="muted" style="font-size:12px">Anything typed in the reply box is added as your reasoning.</div>' : ''}</div>`);
  }
  // progress lines are one-liners; past the last three they fold into a count
  const progress = i.messages.filter((m) => m.progress);
  const folded = new Set(S.allProgress === i.id ? [] : progress.slice(0, -3));
  const timeline = [
    // the commit note is the header's commit line already
    ...i.messages.filter((m) => !folded.has(m) && !(m.system && m.commit)).map((m) => ({
      ts: m.ts,
      html: m.progress
        ? `<div class="sys prog">▸ <b>${esc(m.author)}</b>: ${esc(m.body)} <span class="muted">· ${age(m.ts)} ago</span></div>`
        : m.system
          ? `<div class="sys">${esc(m.body)} <span class="muted">· ${age(m.ts)} ago</span></div>`
          : bubble(m.author, m.ts, m.body, m.attachments.map((id) => st.attachments.get(id)).filter(Boolean), false, '', m.dispatched),
    })),
  ];
  if (folded.size) timeline.push({ ts: [...folded].at(-1).ts, html: `<button class="sys prog more" data-act="allprogress" type="button">▸ ${folded.size} earlier progress update${folded.size === 1 ? '' : 's'} · show</button>` });
  if (i.closed) timeline.push({ ts: i.resolved_at, html: `<div class="sys ${i.status === 'resolved' ? 'ok' : ''}">${i.status === 'resolved' ? '✓' : '✕'} ${statusLabel(i)} by <b>${esc(i.resolved_by)}</b> ${age(i.resolved_at)} ago${i.resolution && i.resolution !== k.done ? `: ${esc(i.resolution)}` : ''}</div>` });
  timeline.sort((a, b) => a.ts - b.ts);
  parts.push(...timeline.map((x) => x.html));

  const body = $('#tBody');
  const html = `<div class="msgs">${parts.join('')}</div>`;
  if (body.dataset.html !== html) {
    const sc = threadScroller();
    const keep = sc.scrollTop;
    body.innerHTML = html;
    body.dataset.html = html;
    // Pictures already in memory are drawn at once, but they only take their height once
    // decoded: keep following the bottom as they do, as showShot does for the ones it loads.
    body.querySelectorAll('img').forEach((img) => img.complete || img.addEventListener('load', () => scrollThread(false), { once: true }));
    linkMediaRefs(body, i);
    if (lastThread !== i.id) stickBottom = true;
    if (stickBottom) scrollThread(true);
    else sc.scrollTop = keep;
    loadInlineFiles();
  }

  if (lastThread !== i.id) {
    $('#reply').value = S.drafts.get(i.id) || '';
    clearPending();
    lastThread = i.id;
  }
  renderMentionRow();
  // "Something else" on a decision: what you type is the decision, and sending it decides
  const own = !i.closed && S.ownAnswer === i.id;
  $('#reply').placeholder = own ? 'Type your decision… (sending it marks the decision decided)' : REPLY_PLACEHOLDER;
  $('#send').textContent = own ? 'Decide' : 'Send';
  $('#sendResolve').textContent = i.closed ? '' : `Send & ${k.verb.toLowerCase()}`;
  $('#sendResolve').classList.toggle('hidden', i.closed || i.options.length > 0);
  $('#waitingNote').innerHTML = i.closed ? '' : i.waiting_on.length ? `waiting on ${i.waiting_on.map((a) => av(a)).join('')}` : '';
}

function editPanel(i) {
  const st = S.st;
  const actors = [...new Set([...AGENTS, ...st.actors.filter((a) => a !== HUMAN)])];
  const candidates = [...st.items.values()].filter((x) => x.id !== i.id && !i.depends_on.includes(x.id) && !x.closed && x.project === i.project && !dependsOn(x, i.id));
  return `<div class="edit-panel">
    <span>To</span><div class="seg">${[HUMAN, ...actors].map((a) => `<button type="button" class="${i.to.includes(a) ? 'on' : ''}" data-toggle-to="${esc(a)}">${esc(a)}</button>`).join('')}</div>
    <span>Priority</span><select data-edit="priority">${PRIORITIES.map((p) => `<option ${p === i.priority ? 'selected' : ''}>${p}</option>`).join('')}</select>
    <span>Needs</span><select data-edit="dep"><option value="">+ add a dependency…</option>${candidates.map((x) => `<option value="${x.id}">${x.id} · ${esc(x.title.slice(0, 60))}</option>`).join('')}</select>
    <span>Title</span><input data-edit="title" value="${esc(i.title)}">
  </div>`;
}

function dependsOn(item, targetId, seen = new Set()) {
  if (seen.has(item.id)) return false;
  seen.add(item.id);
  return item.depends_on.some((d) => d === targetId || dependsOn(S.st.items.get(d), targetId, seen));
}

function bubble(author, ts, body, files = [], isBody = false, kind = '', dispatched = false) {
  const mine = author === HUMAN;
  const media = files.filter((a) => a.media);
  const others = files.filter((a) => !a.media);
  // In a reply the pictures come first, then the words about them, as in any chat app.
  // An item's own description leads with its text, which is usually longer.
  const pics = media.length ? `<div class="shots${isBody ? '' : ' lead'}">${media.map(mediaCard).join('')}</div>` : '';
  return `<div class="msg${mine ? ' mine' : ''}${isBody ? ' body' : ''}">${av(author, true)}<div class="bubble" ${isBody ? `style="--kc:var(--k-${kind})"` : ''}>
    <div class="who"><b>${esc(author)}</b><span>${age(ts)} ago</span>${dispatched ? '<span class="pill watch" title="Posted from a run ccchat watch started, not from a session you have open">⏰ watch run</span>' : ''}</div>
    ${isBody ? '' : pics}
    ${body ? markdown(body) : ''}
    ${isBody ? pics : ''}
    ${others.length ? `<div class="files">${others.map(fileCard).join('')}</div>` : ''}
  </div></div>`;
}

const isTextFile = (a) => /^(text\/|application\/json)/.test(a.mime) || /\.(md|txt|json|ya?ml|toml|csv|diff|patch|log)$/i.test(a.name);
const isImage = (a) => mediaKind(a.mime) === 'image';
const AUTO_IMAGE = 3_000_000; // bigger screenshots wait for a tap (phone data)
function fileCard(a) {
  return `<div class="file" data-file="${a.id}"><div class="fh">📄<span class="n">${esc(a.name)}</span><span class="muted">${fmtSize(a.size)}</span><button class="btn small" data-open-file="${a.id}" type="button">Open</button></div><div class="fb hidden"></div></div>`;
}
// Pictures, videos and recordings show inline, each with its name ("Image 3") and label under it,
// so a message can say which one it means. Tap the name to put it in your reply.
function mediaCard(a) {
  const card = a.media === 'image' ? shotCard(a) : playerCard(a);
  return `<figure class="fig" id="fig-${a.id}">${card}<figcaption><button class="ref" type="button" data-cite="${a.ref}" title="Refer to ${a.ref} in your reply">${a.ref}</button>${a.label ? ` <span class="label">${esc(a.label)}</span>` : ''}</figcaption></figure>`;
}
// Video and audio: a placeholder until loaded (same auth as the API, as a blob), then a player.
function playerCard(a) {
  const f = S.files.get(a.id);
  const tag = a.media === 'video' ? 'video' : 'audio';
  if (f) return `<div class="player ${tag} loaded" data-player="${a.id}"><${tag} src="${f.url}" controls preload="metadata" playsinline title="${esc(a.name)}"></${tag}></div>`;
  return `<button class="player ${tag}" type="button" data-player="${a.id}" title="${esc(a.name)} · ${fmtSize(a.size)}"><span class="ph">${tag === 'video' ? '▶' : '🔊'} ${esc(a.name)}<br><span class="muted">${fmtSize(a.size)}${a.size > AUTO_IMAGE ? ' · tap to load' : ''}</span></span></button>`;
}
async function showPlayer(el, a) {
  if (!a || el.classList.contains('loaded') || el.classList.contains('loading')) return;
  el.classList.add('loading');
  try {
    await loadFile(a);
    el.outerHTML = playerCard(a);
    $(`#fig-${a.id} :is(video, audio)`)?.addEventListener('loadedmetadata', () => scrollThread(false));
  } catch (err) {
    el.classList.remove('loading');
    el.querySelector('.ph')?.insertAdjacentHTML('beforeend', `<br><span class="muted">could not load: ${esc(err.message)}</span>`);
  }
}
// Images show inline in the chat: a placeholder that becomes the picture once loaded
// (fetched with the same auth as the API, as a blob). Tap to view full screen.
function shotCard(a) {
  const f = S.files.get(a.id);
  return `<button class="shot${f ? ' loaded' : ''}" data-shot="${a.id}" type="button" title="${esc(a.name)} · ${fmtSize(a.size)}">${
    f ? `<img src="${f.url}" alt="${esc(a.name)}">` : `<span class="ph">🖼 ${esc(a.name)}<br><span class="muted">${fmtSize(a.size)}${a.size > AUTO_IMAGE ? ' · tap to load' : ''}</span></span>`
  }</button>`;
}
async function showShot(el, a) {
  if (!a || el.classList.contains('loaded') || el.classList.contains('loading')) return;
  el.classList.add('loading');
  try {
    const f = await loadFile(a);
    el.innerHTML = `<img src="${f.url}" alt="${esc(a.name)}">`;
    el.classList.add('loaded');
    el.querySelector('img').addEventListener('load', () => scrollThread(false));
  } catch (err) {
    el.querySelector('.ph')?.insertAdjacentHTML('beforeend', `<br><span class="muted">could not load: ${esc(err.message)}</span>`);
  } finally {
    el.classList.remove('loading');
  }
}
function openLightbox(a) {
  const f = S.files.get(a.id);
  if (!f) return;
  let lb = $('#lightbox');
  if (!lb) {
    document.body.insertAdjacentHTML('beforeend', '<div id="lightbox" class="lightbox hidden" role="dialog" aria-label="Image"><img alt=""><div class="cap"></div></div>');
    lb = $('#lightbox');
    lb.addEventListener('click', () => lb.classList.add('hidden'));
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') lb.classList.add('hidden'); });
  }
  $('img', lb).src = f.url;
  $('img', lb).alt = a.name;
  $('.cap', lb).textContent = `${a.ref ? a.ref + (a.label ? ': ' + a.label : '') + ' · ' : ''}${a.name} · ${fmtSize(a.size)} · tap to close`;
  lb.classList.remove('hidden');
}

async function loadFile(a) {
  if (S.files.has(a.id)) return S.files.get(a.id);
  const res = await api(`/api/attachments/${a.id}`, { raw: true });
  const blob = await res.blob();
  const f = { url: URL.createObjectURL(blob), text: isTextFile(a) ? await blob.text() : null };
  S.files.set(a.id, f);
  return f;
}

async function showFile(el, a) {
  const fb = $('.fb', el);
  try {
    const f = await loadFile(a);
    if (isImage(a)) fb.innerHTML = `<img src="${f.url}" alt="${esc(a.name)}">`;
    else if (f.text != null) fb.innerHTML = /\.(md|markdown)$/i.test(a.name) || a.mime === 'text/markdown' ? markdown(f.text) : `<pre><code>${esc(f.text)}</code></pre>`;
    else fb.innerHTML = `<a href="${f.url}" download="${esc(a.name)}">Download ${esc(a.name)}</a>`;
    fb.classList.remove('hidden');
    $('[data-open-file]', el).textContent = 'Hide';
    scrollThread(false);
    fb.querySelector('img')?.addEventListener('load', () => scrollThread(false));
  } catch (err) {
    fb.textContent = `Could not load: ${err.message}`;
    fb.classList.remove('hidden');
  }
}

function loadInlineFiles() {
  // auto-expand small text files and show images: that's usually what agents are sending you
  document.querySelectorAll('#tBody .file').forEach((el) => {
    const a = S.st.attachments.get(el.dataset.file);
    if (a && isTextFile(a) && a.size < 40000) showFile(el, a);
  });
  document.querySelectorAll('#tBody .shot:not(.loaded)').forEach((el) => {
    const a = S.st.attachments.get(el.dataset.shot);
    if (a && (a.size <= AUTO_IMAGE || S.files.has(a.id))) showShot(el, a); // or one you just sent
  });
  document.querySelectorAll('#tBody button.player').forEach((el) => {
    const a = S.st.attachments.get(el.dataset.player);
    if (a && a.size <= AUTO_IMAGE) showPlayer(el, a);
  });
}

// "Image 3", "fig. 3", "Video 1" in a message become links to that file in the thread: tap one
// to scroll to it. Only names this item has are linked, and never inside code.
function linkMediaRefs(root, item) {
  if (!item.attachments.some((a) => a.media)) return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => n.parentElement.closest('code, pre, a, button, figure, .who, .files') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
  });
  const nodes = [];
  const has = new RegExp(MEDIA_REF_RE.source, 'i'); // MEDIA_REF_RE is global: .test() on it would keep its place
  while (walker.nextNode()) if (has.test(walker.currentNode.data)) nodes.push(walker.currentNode);
  for (const node of nodes) {
    const text = node.data;
    const frag = document.createDocumentFragment();
    let at = 0;
    for (const m of text.matchAll(MEDIA_REF_RE)) {
      const a = mediaByRef(item, m[1], m[2]);
      if (!a) continue;
      frag.append(text.slice(at, m.index));
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'figref';
      b.dataset.goto = a.id;
      b.title = `${a.ref}${a.label ? ': ' + a.label : ''} · ${a.name}`;
      b.textContent = m[0];
      frag.append(b);
      at = m.index + m[0].length;
    }
    if (!at) continue;
    frag.append(text.slice(at));
    node.replaceWith(frag);
  }
}

/** Scroll to a picture, video or recording in the thread and flash it; load it if it waits for a tap. */
function gotoMedia(id) {
  const fig = document.getElementById(`fig-${id}`);
  if (!fig) return;
  const a = S.st.attachments.get(id);
  const shot = $('button.shot:not(.loaded)', fig);
  if (shot) showShot(shot, a);
  const pl = $('button.player', fig);
  if (pl) showPlayer(pl, a);
  // Center it in what you can see of the thread: on a phone the reply box sticks over its bottom.
  // And stop following the bottom: you are reading back now.
  const sc = threadScroller();
  stickBottom = false;
  seenHeight = sc.scrollHeight;
  const box = sc.getBoundingClientRect();
  const comp = $('#tComposer');
  const bottom = comp && getComputedStyle(comp).position === 'sticky' ? comp.getBoundingClientRect().top : box.bottom;
  const room = bottom - box.top;
  const r = fig.getBoundingClientRect();
  // a jump, as chat apps do for a quoted message; the flash shows where you landed
  sc.scrollTop += r.height + 16 > room ? r.top - box.top - 8 : r.top + r.height / 2 - (box.top + room / 2);
  fig.classList.remove('flash');
  void fig.offsetWidth; // restart the animation when tapped twice
  fig.classList.add('flash');
}

/** Put "Image 3" into the reply box at the cursor, to talk about that file. */
function citeInReply(ref) {
  const ta = $('#reply');
  if (!ta) return;
  const { selectionStart: a = ta.value.length, selectionEnd: b = a } = ta;
  const before = ta.value.slice(0, a);
  const ins = `${before && !/\s$/.test(before) ? ' ' : ''}${ref} `;
  ta.value = before + ins + ta.value.slice(b);
  ta.focus();
  ta.selectionStart = ta.selectionEnd = a + ins.length;
  ta.dispatchEvent(new Event('input', { bubbles: true }));
}

// ------------------------------------------------------------------ side: graph + tasks

let graph;
function renderSide() {
  if (!SIDE_VIEWS.includes(S.side)) S.side = 'graph';
  document.body.dataset.side = S.side;
  document.querySelectorAll('.sidetabs .tab').forEach((b) => b.classList.toggle('on', b.dataset.side === S.side));
  $('#graphPane').classList.toggle('hidden', S.side !== 'graph');
  $('#tasksPane').classList.toggle('hidden', S.side !== 'tasks');
  $('#agentsPane').classList.toggle('hidden', S.side !== 'agents');
  if (S.side === 'graph') renderGraph();
  else if (S.side === 'tasks') renderBoard();
  else renderAgents();
}

function renderGraph() {
  graph ||= new Graph($('#graph'), { onSelect: (id) => select(id, { view: !matchMedia('(min-width: 761px)').matches || document.body.dataset.view !== 'graph' }), avatar: (a) => av(a) });
  $('#gClosed').textContent = S.showClosed ? 'Show less done' : 'Show all done';
  renderPlanPicker();
  let items = visible();
  if (S.plan) {
    // One plan: its goal, its items, and whatever outside them they wait on.
    const inPlan = items.filter((i) => i.id === S.plan || i.plan === S.plan);
    const ids = new Set(inPlan.map((i) => i.id));
    items = [...inPlan, ...items.filter((i) => !ids.has(i.id) && i.dependents.some((d) => ids.has(d)))];
  }
  const here = new Set(items.map((i) => i.id));
  // Open work, and how it got here: everything finished that it stands on, all the way back.
  // "Show all done" adds finished work that led nowhere still open.
  const ids = new Set(items.filter((i) => S.showClosed || !i.closed || i.id === S.selected).map((i) => i.id));
  for (const stack = [...ids]; stack.length; ) {
    for (const d of S.st.items.get(stack.pop()).depends_on) if (here.has(d) && !ids.has(d)) { ids.add(d); stack.push(d); }
  }
  const nodes = items.filter((i) => ids.has(i.id)).map((i) => {
    const plan = i.is_plan ? planStatus(S.st, i.id) : null;
    return {
      id: i.id, kind: i.kind, title: i.title, status: i.status, closed: i.closed, created: i.created_at,
      blocked: i.is_blocked && !i.is_plan, blockedBy: i.blocked_by, needsMe: needsMe(i), ready: i.ready,
      goal: i.is_plan, progress: plan && { done: plan.done, total: plan.total },
      who: i.closed ? [] : ownersOf(i, S.st.actors), waitingOn: i.waiting_on,
      // which chain goes first: the one that needs you, then the one being worked on
      rank: needsMe(i) ? 3 : i.status === 'in_progress' ? 2 : i.ready ? 1 : 0,
    };
  });
  const edges = S.st.edges.filter((e) => ids.has(e.from) && ids.has(e.to)).map((e) => ({ source: e.to, target: e.from }));
  graph.setData(nodes, edges, S.selected);
}

function renderPlanPicker() {
  const plans = plansOf(S.st, { project: S.project });
  if (S.plan && !plans.some((p) => p.id === S.plan)) {
    const p = S.st.items.get(S.plan);
    if (!p || !p.is_plan || (S.project !== '*' && p.project !== S.project)) S.plan = '';
    else plans.unshift(p); // a finished plan you picked stays pickable
  }
  const sel = $('#gPlan');
  sel.classList.toggle('hidden', !plans.length && !S.plan);
  const html = `<option value="">All work</option>${plans.map((p) => { const s = planStatus(S.st, p.id); return `<option value="${p.id}">Plan: ${esc(p.title.slice(0, 40))} (${s.done}/${s.total})</option>`; }).join('')}`;
  if (sel.innerHTML !== html) sel.innerHTML = html;
  sel.value = S.plan;
}

function setPlan(id) {
  S.plan = id || '';
  localStorage.setItem('plan', S.plan);
  graph?.reset();
}

/** A plan's goal: "plan 3/8"; an item in one: the plan's name. In the thread head (`link`), a link to it. */
/** "ping · seen" on a ping's card: how far it got. */
function pingPill(i) {
  const p = pingInfo(i);
  const where = p.answeredAt ? 'answered' : p.seenAt ? 'seen' : 'not seen yet';
  return `<span class="pill ping ${p.answeredAt ? 'done' : p.seenAt ? 'seen' : ''}" title="A check-in for ${esc(p.agent || '')}">📣 ${where}</span>`;
}

function planPill(i, link = false) {
  if (i.is_plan) {
    const s = planStatus(S.st, i.id);
    return `<span class="pill plan" title="A plan: ${s.done} of ${s.total} items done">plan ${s.done}/${s.total}</span>`;
  }
  const root = i.plan && S.st.items.get(i.plan);
  if (!root) return '';
  const name = esc(root.title.length > 28 ? root.title.slice(0, 27) + '…' : root.title);
  return link
    ? `<a class="pill plan" href="#/item/${root.id}" title="Part of the plan ${esc(root.title)}">◆ ${name}</a>`
    : `<span class="pill plan" title="Part of the plan ${esc(root.title)}">◆ ${name}</span>`;
}

/** On a plan's goal: where it stands, what is ready, what waits on you, who is free. */
function planPanel(root) {
  const p = planStatus(S.st, root.id);
  const row = (i, extra = '') => {
    const who = ownersOf(i, S.st.actors);
    return `<button class="arow" data-open="${i.id}" type="button">${kindTag(i.kind)}<span class="id">${i.id}</span><span class="t">${esc(i.title)}</span>${extra}<span class="avs">${who.map((a) => av(a)).join('')}</span></button>`;
  };
  const group = (label, list, cls = '', extra = () => '') =>
    list.length ? `<div class="agroup ${cls}"><h4>${label}<span class="count">${list.length}</span></h4>${list.map((i) => row(i, extra(i))).join('')}</div>` : '';
  const done = p.members.filter((i) => i.closed).sort((a, b) => (b.resolved_at || 0) - (a.resolved_at || 0));
  const pct = p.total ? Math.round((100 * p.done) / p.total) : 0;
  const unb = (i) => { const n = i.unblocks - 1; return n > 0 ? `<span class="pill impact">unblocks ${n}</span>` : ''; };
  return `<div class="planbox">
    <div class="phead"><span class="lbl">Plan</span><span>${p.done} of ${p.total} done</span><span class="muted">run by ${av(p.lead)} ${esc(p.lead)}</span><span style="flex:1"></span><button class="btn small" data-plan-graph="${root.id}" type="button">Show in graph</button></div>
    <div class="bar"><i style="width:${pct}%"></i></div>
    ${group('Waiting on you', p.needsYou, 'you', unb)}
    ${group(`Ready, for ${esc(p.lead)} to hand out`, p.handOut, 'ready', unb)}
    ${group('Ready, handed out', p.queued, 'ready', unb)}
    ${group('In progress', p.doing, 'doing', (i) => `<span class="muted age">${age(i.updated_at)}</span>`)}
    ${group('Blocked', p.blocked, '', (i) => `<span class="pill warn">needs ${i.blocked_by.join(', ')}</span>`)}
    ${done.length ? `<details class="agroup"><summary><h4>Done<span class="count">${done.length}</span></h4></summary>${done.map((i) => row(i)).join('')}</details>` : ''}
    ${!p.members.length ? `<div class="muted">No items yet. The agent running it lays them out with <code>ccchat plan apply</code>.</div>` : ''}
    ${p.open.length && (p.handOut.length || p.free.length) ? `<div class="muted pfree">Free: ${p.free.length ? p.free.map((a) => av(a) + ' ' + esc(a)).join(', ') : 'nobody, every agent has work it can do here'}</div>` : ''}
  </div>`;
}

const COLS = [
  { key: 'blocked', label: 'Blocked', color: 'var(--danger)' },
  { key: 'todo', label: 'To do', color: 'var(--accent)' },
  { key: 'progress', label: 'In progress', color: 'var(--k-question)' },
  { key: 'done', label: 'Done', color: 'var(--ok)' },
];
function column(i) {
  if (i.closed) return 'done';
  if (i.is_blocked) return 'blocked';
  return i.status === 'in_progress' ? 'progress' : 'todo';
}

function renderBoard() {
  const who = [['', 'Everyone'], [HUMAN, 'Me'], ...AGENTS.map((a) => [a, a])];
  $('#boardTools').innerHTML = `${who.map(([v, l]) => `<button class="chip${S.boardWho === v ? ' on' : ''}" data-who="${v}" type="button">${l}</button>`).join('')}
    <button class="chip${S.boardAllKinds ? ' on' : ''}" data-allkinds type="button" title="Also show questions, decisions, blockers and notes">All kinds</button>
    <span style="flex:1"></span><button class="btn small" data-newtask type="button">+ Task</button>`;
  let items = visible().filter((i) => (S.boardAllKinds ? true : i.kind === 'task'));
  if (S.boardWho) items = items.filter((i) => expandTo(i.to, null, S.st.actors).includes(S.boardWho) || (i.to.length === 0 && i.from === S.boardWho));
  if (S.q) items = items.filter(matches);
  const by = Object.fromEntries(COLS.map((c) => [c.key, []]));
  for (const i of items) by[column(i)].push(i);
  by.done.sort((a, b) => (b.resolved_at || 0) - (a.resolved_at || 0)).splice(40);
  for (const k of ['blocked', 'todo', 'progress']) by[k].sort(byImpact);
  $('#board').innerHTML = COLS.map((c) => `<div class="col" data-col="${c.key}"><h3><span class="dot" style="background:${c.color}"></span>${c.label}<span class="count section" style="padding:0">${by[c.key].length}</span></h3>
    <div class="cards">${by[c.key].map(taskCard).join('') || '<div class="muted" style="font-size:12px;padding:6px 4px">—</div>'}</div></div>`).join('');
}

function taskCard(i) {
  const to = expandTo(i.to, i.from, S.st.actors);
  const col = column(i);
  const qa = [];
  if (col === 'todo') qa.push(`<button class="btn small" data-quick="start" data-id="${i.id}" type="button">▶ Start</button>`);
  if (col === 'todo' || col === 'progress') qa.push(`<button class="btn small ok" data-quick="done" data-id="${i.id}" type="button">✓ ${i.kind === 'task' ? 'Done' : KINDS[i.kind].done}</button>`);
  return `<div class="tcard${i.id === S.selected ? ' sel' : ''}" data-id="${i.id}" draggable="true" role="button" tabindex="0">
    <div class="r">${i.kind !== 'task' ? kindTag(i.kind) : ''}<span style="font-family:var(--mono);font-size:11px">${i.id}</span>${isUnread(i) ? '<span class="unread"></span>' : ''}<span class="sp"></span>${age(i.last_activity)}</div>
    <div class="t">${esc(i.title)}</div>
    <div class="r">${to.map((a) => av(a)).join('')}${i.priority === 'high' || i.priority === 'urgent' ? `<span class="pill hi">${i.priority}</span>` : ''}${i.is_blocked && !i.is_plan ? `<span class="pill warn">needs ${i.blocked_by.join(', ')}</span>` : ''}${i.unblocks && !i.closed ? `<span class="pill impact">unblocks ${i.unblocks}</span>` : ''}${planPill(i)}${S.project === '*' ? `<span class="pill proj">${esc(i.project)}</span>` : ''}${i.messages.length ? `<span class="pill">${i.messages.length} 💬</span>` : ''}</div>
    ${i.closed && i.resolution && i.resolution !== KINDS[i.kind].done ? `<div class="muted" style="font-size:12px;margin-top:5px">${esc(i.resolution.slice(0, 140))}</div>` : ''}
    ${qa.length ? `<div class="qa">${qa.join('')}</div>` : ''}
  </div>`;
}

// ------------------------------------------------------------------ agents: who is doing what

function agentsNow() {
  const now = Date.now();
  return agentNames(S.st)
    .map((a) => agentStatus(S.st, a, { project: S.project, now }))
    .filter((a) => AGENTS.includes(a.actor) || a.lastSeen);
}

/** One line under the agent's name: what it said, or what its state means for you. */
function agentLine(a) {
  if (a.text) return esc(a.text);
  if (a.state === 'working') return a.focus ? '' : 'On a turn';
  if (a.state === 'listening') return 'Turn over, still listening: a reply reaches it right away';
  if (a.state === 'idle') return 'Not listening: <code>ccchat watch</code> (or you) can start it';
  const away = a.elsewhere[0];
  if (away) return `Nothing in this project. ${AGENT_STATE_LABELS[away.state]} in ${esc(away.project)} · ${age(away.since)}`;
  return a.lastSeen
    ? `Last active ${age(a.lastSeen)} ago. Run <code>ccchat install-hooks</code> in its repo to see live status.`
    : 'Not seen yet';
}

function stateBadge(a) {
  const label = a.state === 'unknown' && a.elsewhere?.length ? 'In another repo' : AGENT_STATE_LABELS[a.state];
  return `<span class="astate ${a.state}"><i class="sdot"></i>${label}</span>`;
}

function renderStrip() {
  const list = agentsNow();
  const html = list.map((a) => `<button class="achip ${a.state}" data-agents="${esc(a.actor)}" type="button" title="${esc(a.actor)}: ${AGENT_STATE_LABELS[a.state]}${a.text ? ' · ' + esc(a.text) : ''}">${av(a.actor)}<i class="sdot"></i><span>${a.state === 'unknown' ? esc(a.actor) : AGENT_STATE_LABELS[a.state].toLowerCase()}</span></button>`).join('');
  const el = $('#agentStrip');
  if (el.innerHTML !== html) el.innerHTML = html;
  $('#tabAgentDot').classList.toggle('hidden', !list.some((a) => a.state === 'working'));
}

/** `home`: the repo the agent's card is about; other repos get a tag. */
function agentRow(i, home, extra = '') {
  const proj = S.project === '*' && i.project !== home ? `<span class="pill proj">${esc(i.project)}</span>` : '';
  return `<button class="arow" data-open="${i.id}" type="button">${kindTag(i.kind)}<span class="id">${i.id}</span><span class="t">${esc(i.title)}</span>${i.is_blocked && !i.is_plan ? '<span class="pill warn">blocked</span>' : ''}${proj}${extra}</button>`;
}

function agentCard(a) {
  const working = a.state === 'working';
  const focus = working ? a.focus : null;
  const group = (label, list, cls = '', max = 4) =>
    list.length
      ? `<div class="agroup ${cls}"><h4>${label}<span class="count">${list.length}</span></h4>${list.slice(0, max).map((i) => agentRow(i, a.project)).join('')}${list.length > max ? `<div class="more">+${list.length - max} more</div>` : ''}</div>`
      : '';
  const doing = a.doing.filter((i) => i !== focus);
  const others = a.sessions.slice(1).map((s) => `<div class="asess">${stateBadge(s)} in ${esc(s.project || '?')} · ${age(s.since)}${s.text ? ` · ${esc(s.text)}` : ''}</div>`).join('');
  const recent = a.recent.map((r) => `<button class="arow recent" data-open="${r.item.id}" type="button"><span class="what">${esc(r.what)}</span><span class="id">${r.item.id}</span><span class="t">${esc(r.item.title)}</span><span class="age">${age(r.ts)}</span></button>`).join('');
  const line = agentLine(a);
  return `<article class="agent ${a.state}${a.needsYou.length ? ' needs' : ''}">
    <header>${av(a.actor, true)}<div class="who"><b>${esc(a.actor)}</b>${stateBadge(a)}${a.since ? `<span class="muted">${age(a.since)}</span>` : ''}${a.stale ? `<span class="pill warn" title="No news from it since">quiet ${age(Math.max(a.since, a.lastSeen))}</span>` : ''}</div>${S.project === '*' && a.project ? `<span class="pill proj">${esc(a.project)}</span>` : ''}<button class="btn small pingbtn" data-ping="${esc(a.actor)}" type="button" title="Ask ${esc(a.actor)} what's going on">📣 Ping</button></header>
    ${line ? `<p class="aline">${line}</p>` : ''}
    ${a.branch || a.commit ? `<div class="abranch" title="Its checkout, as of its last status">⎇ <b>${esc(a.branch || '(no branch)')}</b>${a.commit ? ` · <code>${esc(a.commit.sha.slice(0, 7))}</code> ${esc(a.commit.subject)}${a.commit.ts ? ` <span class="muted">· ${age(a.commit.ts)} ago</span>` : ''}` : ''}</div>` : ''}
    ${pingBlock(a)}
    ${focus ? `<div class="afocus"><span class="lbl">On</span>${agentRow(focus, a.project)}</div>` : ''}
    ${group('Needs you', a.needsYou, 'you')}
    ${a.leads.length ? `<div class="agroup"><h4>Runs<span class="count">${a.leads.length}</span></h4>${a.leads.map((p) => agentRow(p, a.project, planPill(p))).join('')}</div>` : ''}
    ${group(focus ? 'Also in progress' : 'In progress', doing)}
    ${group('Up next', a.next)}
    ${group('Asked', a.asked)}
    ${others ? `<div class="agroup"><h4>Other repos</h4>${others}</div>` : ''}
    ${recent ? `<details class="agroup"${a.doing.length || a.next.length ? '' : ' open'}><summary><h4>Recent</h4></summary>${recent}</details>` : ''}
  </article>`;
}

/** The latest ping to this agent (open, or answered in the last day): asked, seen, answered. */
function pingBlock(a) {
  const now = Date.now();
  const p = pingsFor(S.st, a.actor, { project: S.project, all: true }).find((x) => !x.closed || now - x.askedAt < 24 * 3600_000);
  if (!p) return '';
  const who = p.from === HUMAN ? 'You' : esc(p.from);
  const steps = [`${who} pinged ${age(p.askedAt, now)} ago`];
  if (p.seenAt) steps.push(`seen ${age(p.seenAt, now)} ago`);
  if (p.answeredAt) steps.push(`answered ${age(p.answeredAt, now)} ago`);
  const state = p.answeredAt ? 'done' : p.seenAt ? 'seen' : 'waiting';
  const answer = p.answer && p.answer !== KINDS.question.done ? p.answer : '';
  const body = p.answeredAt
    ? (answer ? `<div class="pans">${esc(answer.length > 280 ? answer.slice(0, 279) + '…' : answer)}</div>` : '')
    : p.seenAt
      ? `<div class="phint">It has seen it; the answer is on its way.</div>`
      : `<div class="phint">${esc(pingHint(S.st, a.actor, p.item.project, now))}</div>`;
  return `<div class="aping ${state}"><button class="arow" data-open="${p.item.id}" type="button"><span class="what">📣</span><span class="t">${steps.join(' · ')}</span><span class="id">${p.item.id}</span></button>${body}</div>`;
}

/** Ask an agent what's going on, from its card. */
function openPing(agent) {
  const project = pingProject(S.st, agent, { preferred: S.project, fallback: [...S.st.items.values()].sort((x, y) => y.last_activity - x.last_activity)[0]?.project || 'default' });
  const open = pingsFor(S.st, agent, { project }).find((p) => p.from === HUMAN);
  const dlg = $('#pingDlg');
  const f = $('#pingForm');
  f.reset();
  $('#pingTitle').textContent = `Ping ${agent}${open ? ' again' : ''}`;
  $('#pingHint').textContent = `In ${project}. ${pingHint(S.st, agent, project)}`;
  dlg.showModal();
  f.onsubmit = async (e) => {
    if (e.submitter?.value !== 'ok') return;
    e.preventDefault();
    const r = pingEvents(S.st, { from: HUMAN, agent, project, message: f.msg.value });
    try {
      await post(r.events);
      dlg.close();
      toast(`Pinged ${agent}`);
    } catch {}
  };
}

function renderAgents() {
  const list = agentsNow();
  const counts = Object.fromEntries(['working', 'listening', 'idle'].map((k) => [k, list.filter((a) => a.state === k).length]));
  const summary = Object.entries(counts).filter(([, n]) => n).map(([k, n]) => `${n} ${AGENT_STATE_LABELS[k].toLowerCase()}`).join(' · ');
  const html = `<div class="ahead2"><span>${summary || 'No agent has reported a status yet'}</span><span class="muted">${S.project === '*' ? 'all projects' : esc(S.project)}</span></div>
    <div class="agrid">${list.map(agentCard).join('')}</div>`;
  const el = $('#agentsPane');
  if (el.innerHTML !== html) {
    const st = el.scrollTop;
    // keep "Recent" open/closed as the user left it
    const open = new Map([...el.querySelectorAll('article.agent')].map((c, n) => [n, c.querySelector('details')?.open]));
    el.innerHTML = html;
    el.querySelectorAll('article.agent').forEach((c, n) => { const d = c.querySelector('details'); if (d && open.get(n) != null) d.open = open.get(n); });
    el.scrollTop = st;
  }
}

// States expire with time ("listening" turns into "idle") and ages move on: refresh now and then.
setInterval(() => {
  if (document.hidden) return;
  renderStrip();
  if (S.side === 'agents') renderAgents();
}, 30000);

// ------------------------------------------------------------------ actions

async function update(i, set, message) {
  const ts = Date.now();
  const evs = [];
  if (message) evs.push(makeEvent(HUMAN, 'message.add', { id: newMessageId(), item_id: i.id, body: message }, ts));
  evs.push(makeEvent(HUMAN, 'item.update', { id: i.id, set }, ts + 1));
  await post(evs);
}

async function sendReply(resolve) {
  const i = S.st.items.get(S.selected);
  if (!i) return;
  const ta = $('#reply');
  const body = ta.value.trim();
  const own = !i.closed && S.ownAnswer === i.id;
  if (own) {
    if (!body) {
      toast('Type your decision first');
      return ta.focus();
    }
    resolve = true;
  }
  if (!body && !S.pendingFiles.length && !resolve) return;
  const btns = [$('#send'), $('#sendResolve')];
  btns.forEach((b) => (b.disabled = true));
  try {
    const ts = Date.now();
    const mid = newMessageId();
    const files = await uploadFiles(i.id, mid, S.pendingFiles, ts);
    const evs = [];
    // Your own decision is recorded once, as the resolution; files still go in a message.
    if ((body && !own) || files.length) evs.push(makeEvent(HUMAN, 'message.add', { id: mid, item_id: i.id, body: own ? '' : body, attachments: files.map((e) => e.data.id) }, ts), ...files);
    if (own) evs.push(makeEvent(HUMAN, 'item.update', { id: i.id, set: { status: 'resolved', chosen_option: null, resolution: body } }, ts + 50));
    else if (resolve) evs.push(makeEvent(HUMAN, 'item.update', { id: i.id, set: { status: 'resolved', resolution: body || KINDS[i.kind].done } }, ts + 50));
    if (own) S.ownAnswer = null;
    ta.value = '';
    ta.style.height = '';
    S.drafts.delete(i.id);
    clearPending();
    stickBottom = true; // you want to see what you just sent
    await post(evs);
  } catch (err) {
    toast(err.message, true);
  } finally {
    btns.forEach((b) => (b.disabled = false));
  }
}

async function chooseOption(i, n) {
  const opt = i.options[n];
  const why = $('#reply').value.trim();
  if (!confirm(`Decide ${i.id}: "${opt}"?${why ? `\n\nReason: ${why}` : ''}`)) return;
  $('#reply').value = '';
  S.drafts.delete(i.id);
  await update(i, { status: 'resolved', chosen_option: opt, resolution: why ? `${opt} — ${why}` : opt }, why || null);
}

async function act(name, i) {
  switch (name) {
    case 'back': return setView('inbox');
    case 'edit': S.editing = !S.editing; return render();
    case 'start': return update(i, { status: 'in_progress' });
    case 'reopen': return update(i, { status: 'open', resolution: null, chosen_option: null });
    case 'cancel': if (confirm(`Cancel ${i.id}?`)) await update(i, { status: 'cancelled' }); return;
    case 'resolve': {
      const text = $('#reply').value.trim();
      if (text) return sendReply(true);
      return update(i, { status: 'resolved', resolution: KINDS[i.kind].done });
    }
    case 'showme': {
      const why = $('#reply').value.trim();
      $('#reply').value = '';
      S.drafts.delete(i.id);
      return post([makeEvent(HUMAN, 'message.add', { id: newMessageId(), item_id: i.id, body: `@${i.from} ${SHOW_ME_TEXT}${why ? `\n\n${why}` : ''}` })]);
    }
    case 'allprogress': S.allProgress = i.id; return render();
  }
}

/** On a resolved item's card: the commit that did it, ready to merge. */
function commitPill(c) {
  return `<span class="pill commit ok" title="${esc(c.sha)}${c.branch ? ' on ' + esc(c.branch) : ''}${c.subject ? ': ' + esc(c.subject) : ''}">✓ ${esc(c.sha.slice(0, 7))} · ready to merge</span>`;
}

// ------------------------------------------------------------------ new item dialog

function renderNewFiles() {
  const el = $('#newFiles');
  el.innerHTML = pendingHtml(S.newFiles, 'new');
  el.hidden = !S.newFiles.length;
}
function addNewFiles(files) {
  if (!files.length) return;
  S.newFiles.push(...namePasted(files));
  renderNewFiles();
}
function clearNewFiles() {
  dropPreviews(S.newFiles);
  S.newFiles = [];
  renderNewFiles();
}

function openNew(kind = 'question') {
  const dlg = $('#newDlg');
  const f = $('#newForm');
  f.reset();
  clearNewFiles();
  // A screenshot pasted into the title or the details goes with the item.
  f.onpaste = (e) => addNewFiles(pastedFiles(e));
  $('#newAttach').onclick = () => $('#newFileInput').click();
  $('#newFileInput').onchange = (e) => { addNewFiles([...e.target.files]); e.target.value = ''; };
  dlg.onclose = clearNewFiles;
  let k = kind;
  const to = new Set(['agents']);
  const renderSeg = () => {
    $('#newKind').innerHTML = Object.entries(KINDS).map(([key, v]) => `<button type="button" class="${key === k ? 'on' : ''}" data-k="${key}">${v.label}</button>`).join('');
    $('#newTo').innerHTML = [['agents', 'All agents'], ...AGENTS.map((a) => [a, a])].map(([v, l]) => `<button type="button" class="${to.has(v) ? 'on' : ''}" data-to="${v}">${l}</button>`).join('');
    $('#newOptsWrap').classList.toggle('hidden', k !== 'decision');
  };
  renderSeg();
  $('#newKind').onclick = (e) => { const b = e.target.closest('[data-k]'); if (b) { k = b.dataset.k; renderSeg(); } };
  $('#newTo').onclick = (e) => {
    const b = e.target.closest('[data-to]');
    if (!b) return;
    const v = b.dataset.to;
    if (v === 'agents') { to.clear(); to.add('agents'); } else { to.delete('agents'); to.has(v) ? to.delete(v) : to.add(v); if (!to.size) to.add('agents'); }
    renderSeg();
  };
  const recent = [...S.st.items.values()].sort((a, b) => b.last_activity - a.last_activity)[0];
  f.project.value = S.project !== '*' ? S.project : recent?.project || '';
  const fillDeps = () => {
    $('#newDeps').innerHTML = [...S.st.items.values()].filter((i) => !i.closed && (!f.project.value || i.project === f.project.value)).sort(byImpact).map((i) => `<option value="${i.id}">${i.id} · ${esc(i.title.slice(0, 70))}</option>`).join('');
  };
  fillDeps();
  f.project.onchange = fillDeps;
  dlg.showModal();
  setTimeout(() => f.title.focus(), 50);
  f.onsubmit = async (e) => {
    if (e.submitter?.value !== 'ok') return;
    e.preventDefault();
    const id = newItemId(k);
    const ts = Date.now();
    try {
      const files = await uploadFiles(id, null, S.newFiles, ts);
      const options = k === 'decision' ? f.options.value.split('\n').map((s) => s.trim()).filter(Boolean) : [];
      const deps = [...$('#newDeps').selectedOptions].map((o) => o.value);
      await post([
        makeEvent(HUMAN, 'item.create', { id, kind: k, title: f.title.value.trim(), body: f.body.value, project: f.project.value.trim() || 'default', to: [...to], priority: f.priority.value, options, depends_on: deps }, ts),
        ...files,
      ]);
      dlg.close();
      select(id);
    } catch (err) {
      toast(err.message, true);
    }
  };
}

// ------------------------------------------------------------------ wiring

document.addEventListener('click', async (e) => {
  const t = e.target;
  const cardEl = t.closest('.card[data-id]');
  if (cardEl) return select(cardEl.dataset.id);
  const kind = t.closest('[data-kind]');
  if (kind && kind.closest('#kindChips')) { S.kind = kind.dataset.kind; return render(); }
  if (t.closest('#toggleDone')) { S.showDone = !S.showDone; return render(); }
  const i = S.st.items.get(S.selected);
  const a = t.closest('[data-act]');
  if (a) return act(a.dataset.act, i);
  if (t.closest('[data-own]') && i) {
    S.ownAnswer = S.ownAnswer === i.id ? null : i.id;
    render();
    if (S.ownAnswer) $('#reply').focus();
    return;
  }
  const opt = t.closest('[data-opt]');
  if (opt && i) return chooseOption(i, Number(opt.dataset.opt));
  const of = t.closest('[data-open-file]');
  if (of) {
    const el = of.closest('.file');
    const fb = $('.fb', el);
    if (!fb.classList.contains('hidden')) { fb.classList.add('hidden'); of.textContent = 'Open'; return; }
    return showFile(el, S.st.attachments.get(el.dataset.file));
  }
  const cite = t.closest('[data-cite]');
  if (cite) return citeInReply(cite.dataset.cite);
  const go = t.closest('[data-goto]');
  if (go) return gotoMedia(go.dataset.goto);
  const pl = t.closest('button[data-player]');
  if (pl) return showPlayer(pl, S.st.attachments.get(pl.dataset.player));
  const shot = t.closest('[data-shot]');
  if (shot) {
    const at = S.st.attachments.get(shot.dataset.shot);
    return shot.classList.contains('loaded') ? openLightbox(at) : showShot(shot, at);
  }
  const men = t.closest('[data-mention]');
  if (men) return toggleMention(men.dataset.mention);
  const unp = t.closest('[data-unpend]');
  if (unp) { dropPreviews(S.pendingFiles.splice(Number(unp.dataset.unpend), 1)); return renderPending(); }
  const unn = t.closest('[data-unnew]');
  if (unn) { dropPreviews(S.newFiles.splice(Number(unn.dataset.unnew), 1)); return renderNewFiles(); }
  const ud = t.closest('[data-undep]');
  if (ud && i) return post([makeEvent(HUMAN, 'edge.remove', { from: i.id, to: ud.dataset.undep, type: 'depends_on' })]);
  const tt = t.closest('[data-toggle-to]');
  if (tt && i) {
    const v = tt.dataset.toggleTo;
    const next = i.to.includes(v) ? i.to.filter((x) => x !== v) : [...i.to, v];
    return update(i, { to: next });
  }
  const side = t.closest('.sidetabs [data-side]');
  if (side) {
    S.side = side.dataset.side;
    localStorage.setItem('side', S.side);
    if (matchMedia('(max-width: 1100px)').matches) setView(S.side);
    return render();
  }
  const tab = t.closest('#tabbar [data-view]');
  if (tab) return setView(tab.dataset.view);
  if (t.closest('[data-agents]')) {
    if (matchMedia('(max-width: 1100px)').matches) return setView('agents');
    S.side = 'agents';
    localStorage.setItem('side', S.side);
    return render();
  }
  const pg = t.closest('[data-plan-graph]');
  if (pg) {
    setPlan(pg.dataset.planGraph);
    if (matchMedia('(max-width: 1100px)').matches) return setView('graph');
    S.side = 'graph';
    localStorage.setItem('side', S.side);
    return render();
  }
  const op = t.closest('[data-open]');
  if (op) return select(op.dataset.open, { view: true });
  const who = t.closest('[data-who]');
  if (who) { S.boardWho = who.dataset.who; return render(); }
  if (t.closest('[data-allkinds]')) { S.boardAllKinds = !S.boardAllKinds; localStorage.setItem('boardAllKinds', S.boardAllKinds ? '1' : '0'); return render(); }
  if (t.closest('[data-newtask]')) return openNew('task');
  const pg2 = t.closest('[data-ping]');
  if (pg2) return openPing(pg2.dataset.ping);
  const q = t.closest('[data-quick]');
  if (q) {
    const it = S.st.items.get(q.dataset.id);
    return q.dataset.quick === 'start' ? update(it, { status: 'in_progress' }) : update(it, { status: 'resolved', resolution: KINDS[it.kind].done });
  }
  const tc = t.closest('.tcard[data-id]');
  if (tc) return select(tc.dataset.id, { view: true });
});

document.addEventListener('change', (e) => {
  const i = S.st.items.get(S.selected);
  const ed = e.target.closest('[data-edit]');
  if (!ed || !i) return;
  if (ed.dataset.edit === 'priority') update(i, { priority: ed.value });
  if (ed.dataset.edit === 'title' && ed.value.trim()) update(i, { title: ed.value.trim() });
  if (ed.dataset.edit === 'dep' && ed.value) post([makeEvent(HUMAN, 'edge.add', { from: i.id, to: ed.value, type: 'depends_on' })]);
});

// a label typed under a preview stays with its file; Enter there must not send or submit
document.addEventListener('input', (e) => {
  const box = e.target.closest?.('[data-plabel]');
  if (!box) return;
  const [list, n] = box.dataset.plabel.split(':');
  const f = (list === 'new' ? S.newFiles : S.pendingFiles)[Number(n)];
  if (f) fileLabels.set(f, box.value);
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && e.target.closest?.('[data-plabel]')) { e.preventDefault(); $('#reply')?.focus(); }
}, true);

// drop files or screenshots on a conversation, or on the New item dialog
dropZone($('#thread'), (files) => { if (S.st.items.get(S.selected)) addPending(files); });
dropZone($('#newForm'), addNewFiles);
// a file dropped anywhere else would make the browser leave the app to show it
document.addEventListener('dragover', (e) => {
  if (!hasFiles(e) || e.defaultPrevented) return; // a drop zone took it
  e.preventDefault();
  e.dataTransfer.dropEffect = 'none';
});
document.addEventListener('drop', (e) => { if (hasFiles(e)) e.preventDefault(); });

// drag & drop on the task board
document.addEventListener('dragstart', (e) => {
  const c = e.target.closest?.('.tcard');
  if (c) e.dataTransfer.setData('text/plain', c.dataset.id);
});
document.addEventListener('dragover', (e) => {
  const col = e.target.closest?.('.col');
  if (!col || hasFiles(e)) return;
  e.preventDefault();
  document.querySelectorAll('.col.drop').forEach((c) => c !== col && c.classList.remove('drop'));
  col.classList.add('drop');
});
document.addEventListener('drop', (e) => {
  const col = e.target.closest?.('.col');
  document.querySelectorAll('.col.drop').forEach((c) => c.classList.remove('drop'));
  if (!col) return;
  e.preventDefault();
  const it = S.st.items.get(e.dataTransfer.getData('text/plain'));
  if (!it) return;
  const to = col.dataset.col;
  if (to === column(it)) return;
  if (to === 'blocked') return toast('Blocked is automatic: add a dependency from the item’s Edit panel.');
  if (to === 'done') return update(it, { status: 'resolved', resolution: KINDS[it.kind].done });
  if (to === 'progress') return update(it, { status: 'in_progress' });
  if (to === 'todo') return update(it, { status: 'open', resolution: null, chosen_option: null });
});
document.addEventListener('keydown', (e) => {
  const c = e.target.closest?.('.tcard');
  if (c && e.key === 'Enter') select(c.dataset.id);
});

$('#project').onchange = (e) => { S.project = e.target.value; localStorage.setItem('project', S.project); graph?.reset(); render(); };
$('#search').oninput = (e) => { S.q = e.target.value.trim(); render(); };
$('#newBtn').onclick = () => openNew();
$('#gFit').onclick = () => graph?.fit();
$('#gClosed').onclick = () => { S.showClosed = !S.showClosed; render(); };
$('#gPlan').onchange = (e) => { setPlan(e.target.value); render(); };

function route() {
  const m = location.hash.match(/^#\/item\/([A-Z]-[0-9A-Z]{5})/i);
  if (m && S.st.items.has(m[1].toUpperCase())) select(m[1].toUpperCase());
}
window.addEventListener('hashchange', route);

(async function boot() {
  try {
    S.me = await api('/api/me');
  } catch (err) {
    setConn('down', err.message);
  }
  await pull();
  if (!S.selected) {
    const first = visible().filter(needsMe).sort(byImpact)[0];
    if (first && matchMedia('(min-width: 761px)').matches) S.selected = first.id;
  }
  route();
  render();
  connectLive();
})();
