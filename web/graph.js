// Dependency graph on a <canvas>: force-directed, but nodes are pulled to a
// column by dependency depth so it reads left → right as "prerequisite →
// what it unblocks". Pan, pinch/wheel zoom, drag nodes, tap to open.

const COL = 190;

export class Graph {
  constructor(canvas, { onSelect, tip }) {
    this.c = canvas;
    this.ctx = canvas.getContext('2d');
    this.onSelect = onSelect;
    this.tip = tip;
    this.nodes = [];
    this.edges = [];
    this.pos = new Map();
    this.view = { x: 0, y: 0, k: 1 };
    this.userMoved = false;
    this.alpha = 1;
    this.selected = null;
    this.pointers = new Map();
    this.hover = null;
    this.raf = 0;
    this.readColors();
    matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => { this.readColors(); this.kick(0); });
    new ResizeObserver(() => this.resize()).observe(canvas);
    this.bind();
  }

  readColors() {
    const cs = getComputedStyle(document.documentElement);
    const v = (n) => cs.getPropertyValue(n).trim();
    this.colors = {
      question: v('--k-question'), decision: v('--k-decision'), blocker: v('--k-blocker'), task: v('--k-task'), note: v('--k-note'),
      me: v('--a-me'), claude: v('--a-claude'), codex: v('--a-codex'), copilot: v('--a-copilot'),
      text: v('--text'), muted: v('--muted'), line: v('--line'), bg: v('--bg'), bg2: v('--bg2'), accent: v('--accent'), danger: v('--danger'), ok: v('--ok'),
    };
  }

  resize() {
    const r = this.c.getBoundingClientRect();
    if (!r.width) return;
    const dpr = window.devicePixelRatio || 1;
    this.w = r.width;
    this.h = r.height;
    this.c.width = Math.round(r.width * dpr);
    this.c.height = Math.round(r.height * dpr);
    this.dpr = dpr;
    if (!this.userMoved) this.fit(false);
    this.kick(0);
  }

  /**
   * nodes: {id, kind, title, closed, blocked, needsMe, depth, goal?, ready?, who?, actor?}
   * edges: {source, target, type:'dep'|'wait', open}
   */
  setData(nodes, edges, selected) {
    const known = new Set(this.nodes.map((n) => n.id));
    const changed = nodes.length !== this.nodes.length || nodes.some((n) => !known.has(n.id)) || edges.length !== this.edges.length;
    this.nodes = nodes;
    this.edges = edges;
    this.selected = selected;
    this.byId = new Map(nodes.map((n) => [n.id, n]));
    this.maxDepth = Math.max(0, ...nodes.filter((n) => !n.actor).map((n) => n.depth));
    for (const n of nodes) {
      if (this.pos.has(n.id)) continue;
      // start new nodes next to a neighbour when possible
      const nb = edges.find((e) => e.source === n.id || e.target === n.id);
      const other = nb && this.pos.get(nb.source === n.id ? nb.target : nb.source);
      const x = n.actor ? (this.maxDepth + 1) * COL : n.depth * COL;
      this.pos.set(n.id, {
        x: other ? other.x + (Math.random() - 0.5) * 60 : x + (Math.random() - 0.5) * 40,
        y: other ? other.y + (Math.random() - 0.5) * 60 : (Math.random() - 0.5) * 300,
        vx: 0, vy: 0, fixed: false,
      });
    }
    if (changed) {
      this.alpha = 1;
      if (!this.userMoved) this._fitAfterSettle = true;
    }
    this.kick(changed ? 1 : 0.05);
  }

  kick(a = 0.3) {
    this.alpha = Math.max(this.alpha, a);
    if (!this.raf) this.raf = requestAnimationFrame((t) => this.frame(t));
  }

  step() {
    const N = this.nodes;
    const a = this.alpha;
    const P = N.map((n) => this.pos.get(n.id));
    for (let i = 0; i < N.length; i++) {
      const p = P[i];
      const tx = N[i].actor ? (this.maxDepth + 1) * COL : N[i].depth * COL;
      p.vx += (tx - p.x) * 0.06 * a;
      p.vy += -p.y * 0.008 * a;
      for (let j = i + 1; j < N.length; j++) {
        const q = P[j];
        let dx = p.x - q.x, dy = p.y - q.y;
        let d2 = dx * dx + dy * dy;
        if (d2 < 1) { dx = Math.random() - 0.5; dy = Math.random() - 0.5; d2 = 1; }
        if (d2 > 250000) continue;
        const f = (2600 * a) / d2;
        const d = Math.sqrt(d2);
        const fx = (dx / d) * f, fy = (dy / d) * f * 1.6; // spread more vertically: columns are fixed-ish
        p.vx += fx; p.vy += fy; q.vx -= fx; q.vy -= fy;
      }
    }
    for (const e of this.edges) {
      const s = this.pos.get(e.source), t = this.pos.get(e.target);
      if (!s || !t) continue;
      const dx = t.x - s.x, dy = t.y - s.y;
      const d = Math.sqrt(dx * dx + dy * dy) || 1;
      const L = e.type === 'wait' ? 150 : 120;
      const f = ((d - L) / d) * 0.05 * a;
      s.vx += dx * f; s.vy += dy * f; t.vx -= dx * f; t.vy -= dy * f;
    }
    for (const p of P) {
      if (p.fixed) { p.vx = p.vy = 0; continue; }
      p.vx *= 0.62; p.vy *= 0.62;
      p.x += Math.max(-40, Math.min(40, p.vx));
      p.y += Math.max(-40, Math.min(40, p.vy));
    }
    this.alpha *= 0.985;
  }

  frame(t) {
    this.raf = 0;
    if (!this.c.offsetParent) return; // hidden; resumes on next kick
    if (this.alpha > 0.004) {
      for (let i = 0; i < 2; i++) this.step();
      if (this._fitAfterSettle && this.alpha < 0.3) { this._fitAfterSettle = false; this.fit(false); }
    }
    this.draw(t);
    const pulse = this.nodes.some((n) => n.needsMe && !n.closed);
    if (this.alpha > 0.004 || this.pointers.size) this.raf = requestAnimationFrame((tt) => this.frame(tt));
    else if (pulse) this._pulseTimer ||= setTimeout(() => { this._pulseTimer = 0; this.kick(0); }, 60);
  }

  fit(animate = true) {
    if (!this.nodes.length || !this.w) return;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const n of this.nodes) {
      const p = this.pos.get(n.id);
      x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y);
    }
    const pad = 90;
    const k = Math.min(1.5, (this.w - pad) / Math.max(1, x1 - x0 + 120), (this.h - pad - 40) / Math.max(1, y1 - y0 + 80));
    this.view = { k, x: this.w / 2 - ((x0 + x1) / 2) * k, y: this.h / 2 + 10 - ((y0 + y1) / 2) * k };
    if (animate) this.userMoved = false;
    this.kick(0);
  }

  toWorld(sx, sy) {
    return { x: (sx - this.view.x) / this.view.k, y: (sy - this.view.y) / this.view.k };
  }

  hit(sx, sy) {
    const { x, y } = this.toWorld(sx, sy);
    let best = null, bd = Infinity;
    for (const n of this.nodes) {
      const p = this.pos.get(n.id);
      const d = Math.hypot(p.x - x, p.y - y);
      const r = (n.actor ? 16 : 18) + 6 / this.view.k;
      if (d < r && d < bd) { best = n; bd = d; }
    }
    return best;
  }

  bind() {
    const c = this.c;
    const local = (e) => { const r = c.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
    c.addEventListener('pointerdown', (e) => {
      c.setPointerCapture(e.pointerId);
      const pt = local(e);
      this.pointers.set(e.pointerId, pt);
      if (this.pointers.size === 1) {
        const n = this.hit(pt.x, pt.y);
        this.drag = { node: n, start: pt, last: pt, moved: 0 };
        if (n) this.pos.get(n.id).fixed = true;
        c.classList.add('dragging');
      } else if (this.pointers.size === 2) {
        const [a, b] = [...this.pointers.values()];
        this.pinch = { d: Math.hypot(a.x - b.x, a.y - b.y), k: this.view.k, mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } };
        if (this.drag?.node) this.pos.get(this.drag.node.id).fixed = false;
        this.drag = null;
      }
      this.kick(0);
    });
    c.addEventListener('pointermove', (e) => {
      const pt = local(e);
      if (!this.pointers.has(e.pointerId)) {
        const n = this.hit(pt.x, pt.y);
        if (n !== this.hover) { this.hover = n; this.showTip(n, pt); this.kick(0); }
        else if (n) this.showTip(n, pt);
        c.style.cursor = n ? 'pointer' : '';
        return;
      }
      this.pointers.set(e.pointerId, pt);
      if (this.pinch && this.pointers.size === 2) {
        const [a, b] = [...this.pointers.values()];
        const d = Math.hypot(a.x - b.x, a.y - b.y);
        this.zoomAt(this.pinch.mid.x, this.pinch.mid.y, (this.pinch.k * d) / this.pinch.d / this.view.k);
        return;
      }
      const dr = this.drag;
      if (!dr) return;
      const dx = pt.x - dr.last.x, dy = pt.y - dr.last.y;
      dr.moved += Math.abs(dx) + Math.abs(dy);
      dr.last = pt;
      if (dr.node) {
        const p = this.pos.get(dr.node.id);
        p.x += dx / this.view.k; p.y += dy / this.view.k;
        this.kick(0.15);
      } else {
        this.view.x += dx; this.view.y += dy;
        this.userMoved = true;
        this.kick(0);
      }
    });
    const up = (e) => {
      this.pointers.delete(e.pointerId);
      if (this.pointers.size < 2) this.pinch = null;
      const dr = this.drag;
      if (dr && this.pointers.size === 0) {
        if (dr.node) {
          const p = this.pos.get(dr.node.id);
          if (dr.moved < 6) { p.fixed = false; if (!dr.node.actor) this.onSelect(dr.node.id); }
          else this.userMoved = true; // keep dragged nodes where the user put them
        }
        this.drag = null;
        c.classList.remove('dragging');
      }
      this.kick(0);
    };
    c.addEventListener('pointerup', up);
    c.addEventListener('pointercancel', up);
    c.addEventListener('pointerleave', () => { if (this.hover) { this.hover = null; this.showTip(null); this.kick(0); } });
    c.addEventListener('wheel', (e) => {
      e.preventDefault();
      const pt = local(e);
      this.zoomAt(pt.x, pt.y, Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015)));
    }, { passive: false });
    c.addEventListener('dblclick', () => this.fit());
  }

  zoomAt(sx, sy, f) {
    const k = Math.max(0.2, Math.min(3, this.view.k * f));
    const w = this.toWorld(sx, sy);
    this.view.k = k;
    this.view.x = sx - w.x * k;
    this.view.y = sy - w.y * k;
    this.userMoved = true;
    this.kick(0);
  }

  showTip(n, pt) {
    if (!this.tip) return;
    if (!n) return this.tip.classList.add('hidden');
    this.tip.classList.remove('hidden');
    this.tip.textContent = n.actor
      ? `${n.title}: waiting on them for ${n.count} item${n.count === 1 ? '' : 's'}`
      : `${n.goal ? 'Plan goal' : n.id} · ${n.title}${n.ready ? ' · ready' : ''}${n.who?.length ? ' · ' + n.who.join(', ') : ''}`;
    this.tip.style.left = Math.min(pt.x + 14, this.w - 200) + 'px';
    this.tip.style.top = pt.y + 14 + 'px';
  }

  draw(t = performance.now()) {
    const { ctx, dpr, view: v, colors: C } = this;
    if (!dpr) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.c.width, this.c.height);
    if (!this.nodes.length) {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = C.muted;
      ctx.font = '14px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('Nothing open here. Dependencies between items show up as a graph.', this.w / 2, this.h / 2);
      return;
    }
    ctx.setTransform(dpr * v.k, 0, 0, dpr * v.k, dpr * v.x, dpr * v.y);

    // highlight the selected node's dependency chain
    const focus = new Set();
    const sel = this.selected && this.byId.get(this.selected);
    if (sel) {
      const walk = (id, dir) => {
        for (const e of this.edges) {
          if (e.type !== 'dep') continue;
          const nxt = dir > 0 ? (e.source === id ? e.target : null) : (e.target === id ? e.source : null);
          if (nxt && !focus.has(nxt)) { focus.add(nxt); walk(nxt, dir); }
        }
      };
      focus.add(sel.id);
      walk(sel.id, 1);
      walk(sel.id, -1);
    }

    for (const e of this.edges) {
      const s = this.pos.get(e.source), d = this.pos.get(e.target);
      if (!s || !d) continue;
      const dim = sel && !(focus.has(e.source) && focus.has(e.target));
      ctx.globalAlpha = dim ? 0.18 : 1;
      if (e.type === 'wait') {
        ctx.setLineDash([4, 5]);
        ctx.strokeStyle = C.muted;
        ctx.lineWidth = 1.2;
        line(ctx, s, d, 18, 15);
        ctx.setLineDash([]);
        continue;
      }
      ctx.strokeStyle = e.open ? C.danger : C.muted;
      ctx.fillStyle = ctx.strokeStyle;
      ctx.lineWidth = e.open ? 2 : 1.3;
      arrow(ctx, s, d, 19, 21);
    }
    ctx.globalAlpha = 1;

    const showLabels = v.k > 0.5;
    for (const n of this.nodes) {
      const p = this.pos.get(n.id);
      const dim = sel && !focus.has(n.id);
      ctx.globalAlpha = dim ? 0.3 : n.closed ? 0.5 : 1;
      if (n.actor) {
        ctx.fillStyle = C[n.id.slice(6)] || C.muted;
        ctx.beginPath(); ctx.arc(p.x, p.y, 15, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = '#111';
        ctx.font = '700 12px system-ui, sans-serif';
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText(({ me: 'ME', claude: 'CL', codex: 'CX', copilot: 'CP' })[n.title] || n.title.slice(0, 2).toUpperCase(), p.x, p.y + 0.5);
        ctx.fillStyle = C.text;
        ctx.font = '600 11px system-ui, sans-serif';
        ctx.textBaseline = 'top';
        ctx.fillText(n.title, p.x, p.y + 19);
        continue;
      }
      if (n.needsMe && !n.closed) {
        const ph = (Math.sin(t / 380) + 1) / 2;
        ctx.strokeStyle = C.accent;
        ctx.lineWidth = 2.5;
        ctx.globalAlpha = (dim ? 0.3 : 1) * (0.35 + 0.65 * (1 - ph));
        ctx.beginPath(); ctx.arc(p.x, p.y, 21 + ph * 6, 0, Math.PI * 2); ctx.stroke();
        ctx.globalAlpha = dim ? 0.3 : 1;
      }
      const r = n.goal ? 19 : 15;
      ctx.fillStyle = n.closed ? C.bg2 : C[n.kind];
      ctx.strokeStyle = n.closed ? C[n.kind] : C.bg;
      ctx.lineWidth = n.closed ? 2 : 2.5;
      shape(ctx, n.kind, p.x, p.y, r);
      ctx.fill(); ctx.stroke();
      if (n.goal) {
        // a plan's goal: bigger, with a second outline
        ctx.strokeStyle = C.text; ctx.lineWidth = 1.5;
        shape(ctx, n.kind, p.x, p.y, r + 4);
        ctx.stroke();
      } else if (n.ready && !n.closed) {
        // ready: nothing in its way and nobody has started it
        ctx.strokeStyle = C.ok; ctx.lineWidth = 2;
        shape(ctx, n.kind, p.x, p.y, 20);
        ctx.stroke();
      }
      if (n.blocked && !n.closed) {
        ctx.setLineDash([3, 3]);
        ctx.strokeStyle = C.danger;
        ctx.lineWidth = 2;
        shape(ctx, n.kind, p.x, p.y, 20);
        ctx.stroke();
        ctx.setLineDash([]);
      }
      if (n.closed) {
        ctx.strokeStyle = C.ok; ctx.lineWidth = 2.5;
        ctx.beginPath(); ctx.moveTo(p.x - 6, p.y); ctx.lineTo(p.x - 1.5, p.y + 5); ctx.lineTo(p.x + 7, p.y - 5); ctx.stroke();
      } else {
        ctx.fillStyle = '#111';
        ctx.font = n.goal ? '700 15px system-ui, sans-serif' : '700 11px system-ui, sans-serif';
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText(n.goal ? '★' : n.id[0], p.x, p.y + 0.5);
      }
      const lab = n.goal ? 6 : 0; // the goal is bigger: its ring and labels sit lower
      if (this.selected === n.id || this.hover === n) {
        ctx.strokeStyle = C.text; ctx.lineWidth = 2;
        ctx.beginPath(); ctx.arc(p.x, p.y, 24 + lab, 0, Math.PI * 2); ctx.stroke();
      }
      if (showLabels || this.selected === n.id || this.hover === n) {
        ctx.textAlign = 'center'; ctx.textBaseline = 'top';
        ctx.fillStyle = C.muted;
        ctx.font = '10px ui-monospace, Menlo, monospace';
        ctx.fillText(n.goal ? `${n.id} · goal` : n.who?.length ? `${n.id} · ${n.who.join(',')}` : n.id, p.x, p.y + 23 + lab);
        ctx.fillStyle = C.text;
        ctx.font = n.goal ? '600 12px system-ui, sans-serif' : '12px system-ui, sans-serif';
        const full = this.selected === n.id || this.hover === n;
        ctx.fillText(full ? n.title.slice(0, 60) : truncate(n.title, 24), p.x, p.y + 36 + lab);
      }
    }
    ctx.globalAlpha = 1;
  }
}

function truncate(s, n) {
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

function shape(ctx, kind, x, y, r) {
  ctx.beginPath();
  if (kind === 'decision') {
    ctx.moveTo(x, y - r * 1.2); ctx.lineTo(x + r * 1.2, y); ctx.lineTo(x, y + r * 1.2); ctx.lineTo(x - r * 1.2, y); ctx.closePath();
  } else if (kind === 'blocker') {
    for (let i = 0; i < 8; i++) {
      const a = Math.PI / 8 + (i * Math.PI) / 4;
      const px = x + Math.cos(a) * r * 1.08, py = y + Math.sin(a) * r * 1.08;
      i ? ctx.lineTo(px, py) : ctx.moveTo(px, py);
    }
    ctx.closePath();
  } else if (kind === 'task') {
    const s = r * 0.95, rr = 5;
    ctx.roundRect(x - s, y - s, s * 2, s * 2, rr);
  } else {
    ctx.arc(x, y, kind === 'note' ? r * 0.85 : r, 0, Math.PI * 2);
  }
}

function line(ctx, s, d, r0, r1) {
  const dx = d.x - s.x, dy = d.y - s.y, L = Math.hypot(dx, dy) || 1;
  ctx.beginPath();
  ctx.moveTo(s.x + (dx / L) * r0, s.y + (dy / L) * r0);
  ctx.lineTo(d.x - (dx / L) * r1, d.y - (dy / L) * r1);
  ctx.stroke();
}

function arrow(ctx, s, d, r0, r1) {
  const dx = d.x - s.x, dy = d.y - s.y, L = Math.hypot(dx, dy) || 1;
  const ux = dx / L, uy = dy / L;
  const ex = d.x - ux * r1, ey = d.y - uy * r1;
  ctx.beginPath();
  ctx.moveTo(s.x + ux * r0, s.y + uy * r0);
  ctx.lineTo(ex - ux * 6, ey - uy * 6);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(ex, ey);
  ctx.lineTo(ex - ux * 10 - uy * 5, ey - uy * 10 + ux * 5);
  ctx.lineTo(ex - ux * 10 + uy * 5, ey - uy * 10 - ux * 5);
  ctx.closePath();
  ctx.fill();
}
