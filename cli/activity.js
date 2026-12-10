// "What's new for this actor?" Shared by inbox, wait, the stop hook and watch.

import { CLOSED, isInvolved, messageIsFor } from '../web/model.js';

/** Bookkeeping lines (e.g. "woke codex") that nobody needs to act on. */
export const isSystemEvent = (e) => e.type === 'message.add' && e.data?.system === true;
/** "codex started working on it", and nothing else in the same update. */
const isStart = (e) => e.type === 'item.update' && e.data?.set?.status === 'in_progress' && Object.keys(e.data.set).length === 1;

/**
 * New activity since `since` (local rowid, exclusive) up to `upTo` (inclusive, optional) that
 * involves `actor` and wasn't written by them, grouped by item. `project` '*' means every repo.
 * Returns [{ item, events }]; each event keeps its local `_rowid`.
 */
export function relevantEvents(store, state, actor, since, { project = '*', upTo = Infinity } = {}) {
  // Status lines ("claude is working") are never news: they would wake every listening agent.
  // Nor is someone starting an item: there is nothing to do about it.
  const events = store.eventsSince(since, 100000).filter((e) => e._rowid <= upTo && e.actor !== actor && e.type !== 'agent.status' && !isSystemEvent(e) && !isStart(e));
  const byItem = new Map();
  for (const e of events) {
    const itemId = e.data.item_id || e.data.id || e.data.from;
    const item = state.items.get(itemId);
    if (!item) continue;
    // "@codex …" is for codex only: the others involved don't get it as news (or get woken).
    if (e.type === 'message.add' && !messageIsFor(state.messages.get(e.data.id), actor, state.actors)) continue;
    // A file sent with a message is news through that message (which lists it), and only for
    // the people the message is for.
    if (e.type === 'attachment.add' && state.messages.has(e.data.message_id)) continue;
    const targets = [item];
    // Resolving something unblocks its dependents: tell the people on those.
    if (e.type === 'item.update' && CLOSED.has(e.data.set?.status)) {
      for (const dep of item.dependents) targets.push(state.items.get(dep));
    }
    // The owner of a plan hears when one of its items is added, finished, cancelled or reopened,
    // even when the work is between others: that is how they know to hand out the next piece.
    const st = e.type === 'item.update' && e.data.set?.status;
    const forLead = item.plan_owner === actor && (e.type === 'item.create' || CLOSED.has(st) || st === 'open');
    for (const t of targets) {
      if (project !== '*' && t.project !== project) continue;
      // ...and once is enough: not again through the plan's goal, which depends on that item.
      if (t !== item && forLead && t.id === item.plan) continue;
      if (!isInvolved(t, actor, state.actors) && !(t === item && forLead)) continue;
      if (!byItem.has(t.id)) byItem.set(t.id, { item: t, events: [] });
      byItem.get(t.id).events.push(t === item ? e : { ...e, _via: item.id });
    }
  }
  return [...byItem.values()];
}

/** Highest local rowid among the events of an activity list. */
export const maxRowidOf = (activity) => Math.max(0, ...activity.flatMap((a) => a.events.map((e) => e._rowid || 0)));
