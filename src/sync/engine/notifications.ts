import type { BookMetadata, BookStateRecord } from '@/types/book';
import type { SyncConflictEvent, SyncEngineStatus, SyncUpdatedEvent } from './contracts';

export interface SyncEventHandlers {
  onStatusChange?: (status: SyncEngineStatus) => void;
  onRemoteStateAdopted?: (state: BookStateRecord, previous?: BookStateRecord) => void;
  onBookConflict?: (conflict: SyncConflictEvent) => void;
  onRemoteBookUpdated?: (meta: BookMetadata, state?: BookStateRecord) => void;
  onSyncUpdated?: (event: SyncUpdatedEvent) => void;
}

const globalSyncUpdatedListeners = new Set<(event: SyncUpdatedEvent) => void>();

export function subscribeSyncUpdated(listener: (event: SyncUpdatedEvent) => void): () => void {
  globalSyncUpdatedListeners.add(listener);
  return () => {
    globalSyncUpdatedListeners.delete(listener);
  };
}

export function clearSyncUpdatedSubscribers() {
  globalSyncUpdatedListeners.clear();
}

export class SyncNotifications {
  private readonly eventSubscribers = new Set<SyncEventHandlers>();

  private readonly handlers: SyncEventHandlers;

  constructor({
    onStatusChange,
    onRemoteStateAdopted,
    onRemoteBookUpdated,
    onSyncUpdated,
  }: SyncEventHandlers) {
    this.handlers = { onStatusChange, onRemoteStateAdopted, onRemoteBookUpdated, onSyncUpdated };
  }

  subscribeEvents(handlers: SyncEventHandlers): () => void {
    this.eventSubscribers.add(handlers);
    return () => {
      this.eventSubscribers.delete(handlers);
    };
  }

  emitSyncUpdated(event: SyncUpdatedEvent): void {
    this.handlers.onSyncUpdated?.(event);
    for (const sub of this.eventSubscribers) {
      sub.onSyncUpdated?.(event);
    }
    for (const listener of globalSyncUpdatedListeners) {
      listener(event);
    }
  }

  emitStatusChange(snap: SyncEngineStatus): void {
    this.handlers.onStatusChange?.(snap);
    for (const sub of this.eventSubscribers) {
      sub.onStatusChange?.(snap);
    }
  }

  emitRemoteStateAdopted(state: BookStateRecord, previous?: BookStateRecord): void {
    this.handlers.onRemoteStateAdopted?.(state, previous);
    for (const sub of this.eventSubscribers) {
      sub.onRemoteStateAdopted?.(state, previous);
    }
  }

  emitRemoteBookUpdated(meta: BookMetadata, state?: BookStateRecord): void {
    this.handlers.onRemoteBookUpdated?.(meta, state);
    for (const sub of this.eventSubscribers) {
      sub.onRemoteBookUpdated?.(meta, state);
    }
  }
}
