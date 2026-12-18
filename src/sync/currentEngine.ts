import type { CloudSyncEngine } from './syncEngine';

// Parser jobs need the current instance without importing the replacement pipeline.
let current: CloudSyncEngine | null = null;

export function getCloudSyncEngine(): CloudSyncEngine | null {
  return current;
}

export function setCloudSyncEngine(engine: CloudSyncEngine | null): void {
  current = engine;
}
