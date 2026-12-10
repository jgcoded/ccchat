// The dependency graph as a flow, top to bottom: what has to happen first sits above
// what it unlocks, and the label on each arrow says why the card below waits for the
// one above ("needs answer", "then", "done"). Chains that don't touch sit side by side,
// the one that needs you first; items linked to nothing come last.
// Scroll to move, drag with the mouse, pinch or Ctrl+wheel to zoom, tap a card to open it.

import { KINDS } from './model.js';
import { esc } from './md.js';

export const CARD_W = 188;
export const CARD_H = 92;
export const GAP_X = 18; // between cards in a row
export const GAP_Y = 92; // between rows: the arrows and their labels live here
const LANE_W = 14; // an arrow that skips rows gets a slot of its own in each row it passes
const CHAIN_GAP = 64; // between chains that don't touch
const SINGLE_HEAD = 28; // room for the heading over the items linked to nothing
const TRUNK = 32; // straight stem under a card before its arrows fan out: the label sits on it
const HEAD = 7; // arrowhead length
const PAD_X = 16, PAD_TOP = 20, PAD_BOTTOM = 40;

/**
 * Where every card and arrow goes.
 *   nodes  [{id, created?, rank?}]  rank: how much it matters now (the chain with the
 *          highest goes first)
 *   edges  [{source, target}]       source has to finish before target can go on
 *   cols   cards that fit side by side on screen: the grid width for loose items
 * Returns {cards: Map id -> {x, y, row, chain}, edges: [{source, target, stops}], single, width, height}.
 *   chain: which chain the card is in, 0 first; loose cards come after every chain.
 *   stops: where the arrow runs, from the bottom of the source ({x, y}), down through each
 *   row it skips ({x, y, y2}), to the top of the target ({x, y}).
 *   single: {x, y} of the heading over the loose items, or null.
 */
export function layoutFlow(nodes, edges, { cols = 3 } = {}) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const succ = new Map(nodes.map((n) => [n.id, []]));
  const pred = new Map(nodes.map((n) => [n.id, []]));
  const seen = new Set();
  for (const e of edges) {
    const k = `${e.source}>${e.target}`;
    if (e.source === e.target || seen.has(k) || !byId.has(e.source) || !byId.has(e.target)) continue;
    seen.add(k);
    succ.get(e.source).push(e.target);
    pred.get(e.target).push(e.source);
  }

  // chains: items linked to each other, however indirectly
  const chainOf = new Map();
  const chains = [];
  const loose = [];
  for (const n of nodes) {
    if (chainOf.has(n.id)) continue;
    if (!succ.get(n.id).length && !pred.get(n.id).length) { loose.push(n); continue; }
    const members = [];
    const stack = [n.id];
    chainOf.set(n.id, chains.length);
    while (stack.length) {
      const id = stack.pop();
      members.push(byId.get(id));
      for (const o of [...succ.get(id), ...pred.get(id)]) {
        if (!chainOf.has(o)) { chainOf.set(o, chains.length); stack.push(o); }
      }
    }
    chains.push(members);
  }
  const rankOf = (list) => Math.max(0, ...list.map((n) => n.rank || 0));
  const firstOf = (list) => Math.min(...list.map((n) => n.created ?? 0));
  chains.sort((a, b) => rankOf(b) - rankOf(a) || b.length - a.length || firstOf(a) - firstOf(b));

  const cards = new Map();
  const routes = [];
  let x0 = 0;
  let height = 0;
  for (const [i, members] of chains.entries()) {
    const { width, rows } = layChain(members, succ, pred, x0, cards, routes, i);
    x0 += width + CHAIN_GAP;
    height = Math.max(height, rows * (CARD_H + GAP_Y) - GAP_Y);
  }
  let single = null;
  if (loose.length) {
    loose.sort((a, b) => (b.rank || 0) - (a.rank || 0) || (a.created ?? 0) - (b.created ?? 0));
    const per = Math.max(1, Math.min(cols, loose.length));
    const top = chains.length ? SINGLE_HEAD : 0; // the heading only says something next to chains
    if (chains.length) single = { x: x0, y: 0 };
    loose.forEach((n, i) => {
      const r = Math.floor(i / per);
      cards.set(n.id, { x: x0 + (i % per) * (CARD_W + GAP_X), y: top + r * (CARD_H + GAP_X), row: r, chain: chains.length });
    });
    x0 += per * (CARD_W + GAP_X) - GAP_X + CHAIN_GAP;
    height = Math.max(height, top + Math.ceil(loose.length / per) * (CARD_H + GAP_X) - GAP_X);
  }
  return { cards, edges: routes, single, width: Math.max(0, x0 - CHAIN_GAP), height };
}

/** One chain, in rows, starting at x0. Fills `cards` and `routes`; returns its size. */
function layChain(members, succ, pred, x0, cards, routes, chain) {
  const ids = members.map((n) => n.id);
  const created = new Map(members.map((n) => [n.id, n.created ?? 0]));

  // Rows: one below the lowest thing it waits for...
  const row = new Map();
  const onPath = new Set();
  const rowOf = (id) => {
    if (row.has(id)) return row.get(id);
    if (onPath.has(id)) return 0; // a loop: nothing stops you making one
    onPath.add(id);
    let r = 0;
    for (const p of pred.get(id)) r = Math.max(r, rowOf(p) + 1);
    onPath.delete(id);
    row.set(id, r);
    return r;
  };
  ids.forEach(rowOf);
  // ...and what waits for nothing moves down to just above what it unblocks,
  // so a question sits next to the task that needs its answer, not rows away.
  for (const id of ids) {
    if (!pred.get(id).length && succ.get(id).length) row.set(id, Math.max(0, Math.min(...succ.get(id).map((s) => row.get(s))) - 1));
  }

  // Vertices: the cards, plus a lane in each row an arrow skips.
  const rows = [];
  const V = new Map();
  const put = (v, r) => { v.row = r; (rows[r] ||= []).push(v); V.set(v.id, v); };
  for (const id of ids) put({ id, w: CARD_W, up: [], down: [], card: true, key: created.get(id) }, row.get(id));
  const paths = [];
  for (const id of ids) {
    for (const t of succ.get(id)) {
      const a = V.get(id), b = V.get(t);
      const path = [a];
      if (b.row > a.row) {
        let prev = a;
        for (let r = a.row + 1; r < b.row; r++) {
          const lane = { id: `${id}>${t}#${r}`, w: LANE_W, up: [prev], down: [], key: a.key };
          prev.down.push(lane);
          put(lane, r);
          path.push(lane);
          prev = lane;
        }
        prev.down.push(b);
        b.up.push(prev);
      } // else part of a loop: drawn as it falls, left out of the ordering
      path.push(b);
      paths.push({ source: id, target: t, path });
    }
  }
  for (let r = 0; r < rows.length; r++) rows[r] ||= [];

  // Order in each row: start by age, then move each next to what it's linked to
  // (barycenters, sweeping down and up), keeping the order with the fewest crossings.
  for (const r of rows) r.sort((a, b) => a.key - b.key);
  const index = () => rows.forEach((r) => r.forEach((v, i) => (v.pos = i)));
  index();
  const crossings = () => {
    let c = 0;
    for (let r = 0; r + 1 < rows.length; r++) {
      const segs = [];
      for (const v of rows[r]) for (const d of v.down) if (d.row === r + 1) segs.push([v.pos, d.pos]);
      for (let i = 0; i < segs.length; i++) {
        for (let j = i + 1; j < segs.length; j++) if ((segs[i][0] - segs[j][0]) * (segs[i][1] - segs[j][1]) < 0) c++;
      }
    }
    return c;
  };
  let best = rows.map((r) => [...r]);
  let fewest = crossings();
  for (let it = 0; it < 8 && fewest > 0; it++) {
    const down = it % 2 === 0;
    const order = down ? rows.map((_, i) => i).slice(1) : rows.map((_, i) => i).reverse().slice(1);
    for (const r of order) {
      for (const v of rows[r]) {
        const ns = down ? v.up : v.down;
        v.b = ns.length ? ns.reduce((s, n) => s + n.pos, 0) / ns.length : v.pos;
      }
      rows[r].sort((a, b) => a.b - b.b);
      rows[r].forEach((v, i) => (v.pos = i));
    }
    const c = crossings();
    if (c < fewest) { fewest = c; best = rows.map((r) => [...r]); }
  }
  rows.splice(0, rows.length, ...best);
  index();

  // x: each card under the middle of what it's linked to, without crowding its row.
  // Pushing right from the left and left from the right both keep the spacing; their
  // average does too, and doesn't lean to one side.
  const sep = (a, b) => (a.w + b.w) / 2 + (a.card || b.card ? GAP_X : 6);
  for (const r of rows) r.forEach((v, i) => (v.x = i ? r[i - 1].x + sep(r[i - 1], v) : 0));
  const settle = (r, side) => {
    const want = r.map((v) => (v[side].length ? v[side].reduce((s, n) => s + n.x, 0) / v[side].length : v.x));
    const fwd = [], bwd = [];
    for (let i = 0; i < r.length; i++) fwd[i] = i ? Math.max(want[i], fwd[i - 1] + sep(r[i - 1], r[i])) : want[i];
    for (let i = r.length - 1; i >= 0; i--) bwd[i] = i < r.length - 1 ? Math.min(want[i], bwd[i + 1] - sep(r[i], r[i + 1])) : want[i];
    r.forEach((v, i) => (v.x = (fwd[i] + bwd[i]) / 2));
  };
  for (let it = 0; it < 6; it++) {
    if (it % 2 === 0) for (let r = 1; r < rows.length; r++) settle(rows[r], 'up');
    else for (let r = rows.length - 2; r >= 0; r--) settle(rows[r], 'down');
  }
  let lo = Infinity, hi = -Infinity;
  for (const v of V.values()) { lo = Math.min(lo, v.x - v.w / 2); hi = Math.max(hi, v.x + v.w / 2); }
  const X = (v) => x0 + v.x - lo;
  const top = (r) => r * (CARD_H + GAP_Y);
  for (const v of V.values()) if (v.card) cards.set(v.id, { x: X(v) - CARD_W / 2, y: top(v.row), row: v.row, chain });

  // Arrows land side by side on the top of a card, in the order they come from.
  const port = new Map();
  for (const v of V.values()) {
    if (!v.card || !v.up.length) continue;
    const from = [...v.up].sort((a, b) => a.x - b.x);
    const step = Math.min(16, (CARD_W - 48) / Math.max(1, from.length - 1));
    from.forEach((u, i) => port.set(`${u.id}>${v.id}`, X(v) + (i - (from.length - 1) / 2) * step));
  }
  for (const { source, target, path } of paths) {
    const a = path[0], b = path[path.length - 1], last = path[path.length - 2];
    const stops = [{ x: X(a), y: top(a.row) + CARD_H }];
    for (const lane of path.slice(1, -1)) stops.push({ x: X(lane), y: top(lane.row), y2: top(lane.row) + CARD_H });
    stops.push({ x: port.get(`${last.id}>${b.id}`) ?? X(b), y: top(b.row) });
    routes.push({ source, target, stops });
  }
  return { width: hi - lo, rows: rows.length };
}

/** What the arrows out of `n` say about it, for the card they point to. */
export function edgeLabel(n) {
  if (n.status === 'cancelled') return 'cancelled';
  if (n.closed) return { question: 'answered', decision: 'decided', blocker: 'cleared', task: 'done', note: 'read' }[n.kind];
  return { question: 'needs answer', decision: 'needs decision', blocker: 'blocks', task: 'then', note: 'read first' }[n.kind];
}

/** The line at the bottom of a card: where it stands, in words. */
export function statusOf(n) {
  if (n.goal) return { cls: 'goal', text: n.progress ? `${n.progress.done} of ${n.progress.total} done` : 'Goal' };
  if (n.status === 'cancelled') return { cls: 'done', text: 'Cancelled' };
  if (n.closed) return { cls: 'done', text: `✓ ${KINDS[n.kind].done}` };
  // yours, but held up by something else: what it waits for is the news
  if (n.blocked) return { cls: 'wait', text: `Waiting on ${n.blockedBy.slice(0, 2).join(', ')}${n.blockedBy.length > 2 ? '…' : ''}` };
  if (n.needsMe) return { cls: 'you', text: { question: 'Needs your answer', decision: 'Needs your decision' }[n.kind] || 'Needs you' };
  if (n.status === 'in_progress') return { cls: 'now', text: 'In progress' };
  if (n.ready) return { cls: 'next', text: 'Ready to start' };
  return { cls: 'open', text: n.waitingOn?.length ? `Waiting on ${n.waitingOn.join(', ')}` : 'Open' };
}

function pathOf(stops) {
  const [s, ...rest] = stops;
  let d = `M${s.x} ${s.y}V${s.y + TRUNK}`;
  let cx = s.x, cy = s.y + TRUNK;
  rest.forEach((p, i) => {
    const end = i === rest.length - 1;
    const ty = p.y - (end ? HEAD : 0);
    const my = (cy + ty) / 2;
    d += `C${cx} ${my} ${p.x} ${my} ${p.x} ${ty}`;
    if (!end) { d += `V${p.y2}`; cx = p.x; cy = p.y2; }
  });
  return d;
}

const headOf = (p) => `M${p.x - 5} ${p.y - HEAD - 1}L${p.x + 5} ${p.y - HEAD - 1}L${p.x} ${p.y}Z`;
const edgeClass = (n) => (n.closed ? 'done' : n.needsMe && !n.blocked ? 'you' : 'open');
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

export class Graph {
  /** el: an empty element to fill; onSelect(id) when a card is tapped; avatar(name) -> html. */
  constructor(el, { onSelect, avatar = () => '' }) {
    this.el = el;
    this.onSelect = onSelect;
    this.avatar = avatar;
    this.nodes = [];
    this.edges = [];
    this.k = 1;
    this.needView = true;
    this.fitted = false;
    this.cols = 3;
    el.innerHTML = '<div class="flow-size"><div class="flow-layer"><svg class="flow-edges"></svg><div class="flow-cards"></div></div></div>'
      + '<div class="flow-empty hidden">Nothing open here. Work shows up here top to bottom: what has to happen first, then what it unlocks.</div>';
    this.size = el.querySelector('.flow-size');
    this.layer = el.querySelector('.flow-layer');
    this.svg = el.querySelector('.flow-edges');
    this.cardsEl = el.querySelector('.flow-cards');
    this.empty = el.querySelector('.flow-empty');
    new ResizeObserver(() => this.resized()).observe(el);
    this.bind();
  }

  /**
   * nodes: {id, kind, title, status, closed, created, rank, blocked, blockedBy, needsMe, ready,
   *         goal, progress?, who, waitingOn}
   * edges: {source, target}: source has to finish before target
   */
  setData(nodes, edges, selected) {
    const sig = JSON.stringify([nodes, edges, selected]);
    if (sig === this.sig) return;
    this.sig = sig;
    this.nodes = nodes;
    this.edges = edges;
    this.selected = selected;
    this.byId = new Map(nodes.map((n) => [n.id, n]));
    const shape = JSON.stringify([nodes.map((n) => [n.id, n.rank, n.created]), edges.map((e) => [e.source, e.target])]);
    if (shape !== this.shape) { this.shape = shape; this.relayout(); }
    this.render();
    if (this.needView) this.home();
  }

  /** Show where the work is next time there's data: after switching plan or project. */
  reset() {
    this.needView = true;
    this.fitted = false;
  }

  relayout() {
    this.lay = layoutFlow(this.nodes, this.edges, { cols: this.cols });
    this.W = this.lay.width + PAD_X * 2;
    this.H = this.lay.height + PAD_TOP + PAD_BOTTOM;
  }

  resized() {
    const w = this.el.clientWidth;
    if (!w) return;
    const cols = Math.max(1, Math.floor((w - PAD_X * 2 + GAP_X) / (CARD_W + GAP_X)));
    if (cols !== this.cols) {
      this.cols = cols;
      if (this.lay) { this.relayout(); this.render(); }
    }
    if (this.needView && this.lay) this.home();
  }

  /** Everything the selected item waits on, and everything that waits on it. */
  chainOf(id) {
    if (!id || !this.byId.has(id)) return null;
    const keep = new Set([id]);
    const walk = (from, up) => {
      for (const e of this.edges) {
        const next = up ? (e.target === from ? e.source : null) : (e.source === from ? e.target : null);
        if (next && !keep.has(next)) { keep.add(next); walk(next, up); }
      }
    };
    walk(id, true);
    walk(id, false);
    return keep;
  }

  render() {
    const L = this.lay;
    this.empty.classList.toggle('hidden', this.nodes.length > 0);
    const focus = this.chainOf(this.selected);
    const dim = (id) => (focus && !focus.has(id) ? ' dim' : '');
    const svg = [];
    const labels = [];
    const out = new Map();
    for (const r of L.edges) {
      if (!out.has(r.source)) out.set(r.source, []);
      out.get(r.source).push(r);
    }
    for (const [id, rs] of out) {
      const n = this.byId.get(id);
      const cls = edgeClass(n);
      for (const r of rs) {
        const stops = r.stops.map((p) => ({ x: p.x + PAD_X, y: p.y + PAD_TOP, y2: p.y2 + PAD_TOP }));
        const d = focus && !(focus.has(r.source) && focus.has(r.target)) ? ' dim' : '';
        svg.push(`<g class="e ${cls}${d}"><path d="${pathOf(stops)}"/><path class="head" d="${headOf(stops[stops.length - 1])}"/></g>`);
      }
      // one label on the stem they share; arrows into the goal need none
      if (rs.every((r) => this.byId.get(r.target)?.goal)) continue;
      const s = rs[0].stops[0];
      labels.push(`<span class="flabel ${cls}${dim(id)}" style="left:${s.x + PAD_X}px;top:${s.y + PAD_TOP + TRUNK / 2}px">${esc(edgeLabel(n))}</span>`);
    }
    const cards = this.nodes.map((n) => {
      const c = L.cards.get(n.id);
      return c ? this.cardHtml(n, c.x + PAD_X, c.y + PAD_TOP, dim(n.id)) : '';
    });
    if (L.single) cards.push(`<div class="fgroup" style="left:${L.single.x + PAD_X}px;top:${L.single.y + PAD_TOP}px">Not linked to other items</div>`);
    this.svg.setAttribute('width', this.W);
    this.svg.setAttribute('height', this.H);
    this.svg.innerHTML = svg.join('');
    this.cardsEl.innerHTML = cards.join('') + labels.join('');
    this.layer.style.width = `${this.W}px`;
    this.layer.style.height = `${this.H}px`;
    this.applyScale();
  }

  cardHtml(n, x, y, dim) {
    const st = statusOf(n);
    const top = n.goal
      ? `<span class="fc-top"><b>★ Goal</b><span>${esc(n.id)}</span></span>`
      : `<span class="fc-top"><span>${esc(n.id)}</span><span class="fc-kind">${KINDS[n.kind].label}</span></span>`;
    const who = !n.goal && n.who?.length ? `<span class="fc-who">${n.who.map((a) => this.avatar(a)).join('')}</span>` : '';
    const bar = n.goal && n.progress?.total ? `<span class="fc-bar"><i style="width:${Math.round((100 * n.progress.done) / n.progress.total)}%"></i></span>` : '<i class="dot"></i>';
    const cls = `fcard k-${n.kind} st-${st.cls}${n.goal ? ' goal' : ''}${this.selected === n.id ? ' sel' : ''}${dim}`;
    return `<button type="button" class="${cls}" data-id="${esc(n.id)}" title="${esc(n.title)}" style="left:${x}px;top:${y}px">`
      + `${top}<span class="fc-title">${esc(n.title)}</span><span class="fc-st">${bar}<span class="fc-stt">${esc(st.text)}</span>${who}</span></button>`;
  }

  applyScale() {
    this.size.style.width = `${this.W * this.k}px`;
    this.size.style.height = `${this.H * this.k}px`;
    this.layer.style.transform = `scale(${this.k})`;
  }

  /**
   * The card to show first: the one you picked, else what needs you, what's started, what's
   * ready; in the chain shown first, the highest up.
   */
  focusCard() {
    const pick = this.selected && this.lay.cards.get(this.selected);
    if (pick) return pick;
    const order = (n, c) => [-(n.rank || 0), c.chain, c.y, c.x];
    let best = null, key = null;
    for (const n of this.nodes) {
      const c = this.lay.cards.get(n.id);
      if (!c || n.closed) continue;
      const k = order(n, c);
      const i = key ? k.findIndex((v, j) => v !== key[j]) : 0;
      if (!key || (i >= 0 && k[i] < key[i])) { best = c; key = k; }
    }
    return best;
  }

  /** Full size, scrolled to where the work is: what came before above it, what's next below. */
  home() {
    const el = this.el, vw = el.clientWidth, vh = el.clientHeight;
    if (!vw || !this.lay) { this.needView = true; return; }
    this.needView = false;
    this.fitted = false;
    this.k = clamp(vw / this.W, 0.8, 1);
    this.applyScale();
    const f = this.focusCard();
    if (!f) return el.scrollTo(0, 0);
    el.scrollLeft = this.size.offsetLeft + (f.x + PAD_X + CARD_W / 2) * this.k - vw / 2;
    el.scrollTop = (f.y + PAD_TOP) * this.k - vh * 0.3;
  }

  /** Everything on screen at once; again to go back to where the work is. */
  fit() {
    const el = this.el, vw = el.clientWidth, vh = el.clientHeight;
    if (!vw || !this.lay) return;
    if (this.fitted) return this.home();
    this.k = clamp(Math.min(vw / this.W, vh / this.H), 0.25, 1);
    this.applyScale();
    el.scrollTo(0, 0);
    this.fitted = true;
  }

  /** Zoom to k, keeping the point (px, py) of the view where it is. */
  zoomTo(k, px, py) {
    const el = this.el;
    k = clamp(k, 0.25, 1.6);
    const wx = (el.scrollLeft + px - this.size.offsetLeft) / this.k;
    const wy = (el.scrollTop + py) / this.k;
    this.k = k;
    this.fitted = false;
    this.applyScale();
    el.scrollLeft = this.size.offsetLeft + wx * k - px;
    el.scrollTop = wy * k - py;
  }

  bind() {
    const el = this.el;
    el.addEventListener('click', (e) => {
      const c = e.target.closest('.fcard');
      if (c) this.onSelect(c.dataset.id);
    });
    el.addEventListener('dblclick', (e) => { if (!e.target.closest('.fcard')) this.fit(); });
    // drag the background with the mouse to move around; touch scrolls by itself
    el.addEventListener('pointerdown', (e) => {
      if (e.pointerType !== 'mouse' || e.button !== 0 || e.target.closest('.fcard')) return;
      const r = el.getBoundingClientRect();
      if (e.clientX - r.left >= el.clientWidth || e.clientY - r.top >= el.clientHeight) return; // a scrollbar
      this.pan = { x: e.clientX, y: e.clientY, l: el.scrollLeft, t: el.scrollTop };
      el.setPointerCapture(e.pointerId);
      el.classList.add('panning');
    });
    el.addEventListener('pointermove', (e) => {
      if (!this.pan) return;
      el.scrollLeft = this.pan.l - (e.clientX - this.pan.x);
      el.scrollTop = this.pan.t - (e.clientY - this.pan.y);
    });
    const stop = () => { this.pan = null; el.classList.remove('panning'); };
    el.addEventListener('pointerup', stop);
    el.addEventListener('pointercancel', stop);
    // Ctrl+wheel and trackpad pinch zoom; a plain wheel scrolls
    el.addEventListener('wheel', (e) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const r = el.getBoundingClientRect();
      this.zoomTo(this.k * Math.exp(-clamp(e.deltaY, -50, 50) * 0.006), e.clientX - r.left, e.clientY - r.top);
    }, { passive: false });
    // two fingers zoom; one scrolls as usual
    const spread = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
    el.addEventListener('touchstart', (e) => { if (e.touches.length === 2) this.pinch = { d: spread(e.touches), k: this.k }; }, { passive: true });
    el.addEventListener('touchmove', (e) => {
      if (!this.pinch || e.touches.length !== 2) return;
      if (e.cancelable) e.preventDefault();
      const r = el.getBoundingClientRect();
      const [a, b] = e.touches;
      this.zoomTo((this.pinch.k * spread(e.touches)) / this.pinch.d, (a.clientX + b.clientX) / 2 - r.left, (a.clientY + b.clientY) / 2 - r.top);
    }, { passive: false });
    el.addEventListener('touchend', (e) => { if (e.touches.length < 2) this.pinch = null; });
  }
}
