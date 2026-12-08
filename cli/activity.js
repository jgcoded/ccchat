// "What's new for this actor?" Shared by inbox, wait, the stop hook and watch.

import { CLOSED, isInvolved, messageIsFor } from '../web/model.js';

/** Bookkeeping lines (e.g. "woke codex") that nobody needs to act on. */
export const isSystemEvent = (e) => e.type === 'message.add' && e.data?.system === true;

/**
 * New activity since `since` (local rowid, exclusive) up to `upTo` (inclusive, optional) that
 * involves `actor` and wasn't written by them, grouped by item. `project` '*' means every repo.
 * Returns [{ item, events }]; each event keeps its local `_rowid`.
 */
export function relevantEvents(store, state, actor, since, { project = '*', upTo = Infinity } = {}) {
  const events = store.eventsSince(since, 100000).filter((e) => e._rowid <= upTo && e.actor !== actor && !isSystemEvent(e));
  const byItem = new Map();
  for (const e of events) {
    const itemId = e.data.item_id || e.data.id || e.data.from;
    const item = state.items.get(itemId);
    if (!item) continue;
    // "@codex …" is for codex only: the others involved don't get it as news (or get woken).
    if (e.type === 'message.add' && !messageIsFor(state.messages.get(e.data.id), actor, state.actors)) continue;
    const targets = [item];
    // Resolving something unblocks its dependents: tell the people on those.
    if (e.type === 'item.update' && CLOSED.has(e.data.set?.status)) {
      for (const dep of item.dependents) targets.push(state.items.get(dep));
    }
    for (const t of targets) {
      if (project !== '*' && t.project !== project) continue;
      if (!isInvolved(t, actor, state.actors)) continue;
      if (!byItem.has(t.id)) byItem.set(t.id, { item: t, events: [] });
      byItem.get(t.id).events.push(t === item ? e : { ...e, _via: item.id });
    }
  }
  return [...byItem.values()];
}

/** Highest local rowid among the events of an activity list. */
export const maxRowidOf = (activity) => Math.max(0, ...activity.flatMap((a) => a.events.map((e) => e._rowid || 0)));
