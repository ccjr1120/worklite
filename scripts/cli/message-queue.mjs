import { randomUUID } from 'node:crypto';

export const queueStatus = { queued: 'Queued', delivered: 'Delivered', consumed: 'Consumed', cancelled: 'Cancelled' };

// Keep consumed receipts internally to prevent stale snapshots or retries resurrecting them.
export const visibleQueueEntries = (entries) => entries.filter((entry) => entry.status !== 'consumed');

/** Transport receipts only: the platform owns persistence, scheduling and consumption. */
export class MessageQueue {
  constructor() { this.entries = new Map(); }
  enqueue(text) {
    const entry = { id: `queued_cli_${randomUUID()}`, text, status: 'queued' };
    this.entries.set(entry.id, entry); return entry;
  }
  get pending() { return [...this.entries.values()].filter((entry) => entry.status === 'queued'); }
  cancelPending() { for (const entry of this.pending) { entry.status = 'cancelled'; entry.error = undefined; } }
  reconcile(view) {
    if (!view) return;
    for (const message of view.messages || []) {
      if (message.role !== 'user' || !message.id.startsWith('queued_')) continue;
      this.entries.set(message.id, { ...this.entries.get(message.id), id: message.id, text: message.content, status: 'consumed', error: undefined });
    }
    const queued = new Set();
    for (const message of view.queuedMessages || []) {
      queued.add(message.id);
      if (this.entries.get(message.id)?.status === 'consumed') continue;
      this.entries.set(message.id, { ...this.entries.get(message.id), id: message.id, text: message.message, status: 'delivered', error: undefined });
    }
    // Disappearance alone is never evidence of consumption (e.g. cancellation/removal).
    if (view.status === 'cancelled') for (const entry of this.entries.values()) {
      if (entry.status === 'delivered' && !queued.has(entry.id)) entry.status = 'cancelled';
    }
  }
  rows() { return visibleQueueEntries([...this.entries.values()]).map((entry) => ({ ...entry })); }
}
