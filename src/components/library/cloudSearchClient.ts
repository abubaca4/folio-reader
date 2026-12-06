import type { CloudFileEntry } from '@/storage/providers';
import type { MetadataCatalogEntry } from '@/sync/metadataCatalog';
import {
  type CloudSearchDataset,
  type CloudSearchMode,
  type CloudSearchWorkerInboundMessage,
  type CloudSearchWorkerOutboundMessage,
  type CloudSortDirection,
  type CloudSortField,
  createCloudSearchDataset,
  executeCloudSearch,
} from '@/workers/cloudSearchCore';

export interface SearchWorkerLike {
  postMessage: (message: CloudSearchWorkerInboundMessage) => void;
  onmessage: ((event: MessageEvent<CloudSearchWorkerOutboundMessage>) => void) | null;
  terminate: () => void;
}

export interface CloudSearchRequestParams {
  query: string;
  mode: CloudSearchMode;
  currentPath: string;
  sortField: CloudSortField;
  sortDir: CloudSortDirection;
  foldersFirst: boolean;
  remoteEntries?: readonly CloudFileEntry[];
}

export class CloudSearchWorkerClient {
  private readonly worker: SearchWorkerLike | null;
  private inlineDataset: CloudSearchDataset = createCloudSearchDataset([], []);
  private latestRequestId = 0;
  private pendingResolve: ((entries: CloudFileEntry[] | null) => void) | null = null;
  private disposed = false;

  constructor(workerOverride?: SearchWorkerLike | null) {
    if (workerOverride !== undefined) {
      this.worker = workerOverride;
    } else if (typeof Worker !== 'undefined') {
      this.worker = new Worker(new URL('../../workers/cloudSearch.worker.ts', import.meta.url), {
        type: 'module',
      });
    } else {
      this.worker = null;
    }

    if (this.worker) {
      this.worker.onmessage = (event) => {
        const data = event.data;
        if (!data || data.type !== 'searchResult') return;
        // Drop any stale response from an earlier superseded search request
        if (data.requestId !== this.latestRequestId) return;
        const resolve = this.pendingResolve;
        this.pendingResolve = null;
        resolve?.(data.entries);
      };
    }
  }

  get currentRequestId(): number {
    return this.latestRequestId;
  }

  setDataset(
    fileEntries: readonly CloudFileEntry[],
    catalogEntries: readonly MetadataCatalogEntry[]
  ): void {
    if (this.disposed) return;
    if (this.worker) {
      this.worker.postMessage({
        type: 'setDataset',
        fileEntries: [...fileEntries],
        catalogEntries: [...catalogEntries],
      });
    } else {
      this.inlineDataset = createCloudSearchDataset(fileEntries, catalogEntries);
    }
  }

  cancelPending(): void {
    this.latestRequestId += 1;
    const resolve = this.pendingResolve;
    this.pendingResolve = null;
    resolve?.(null);
  }

  search(params: CloudSearchRequestParams): Promise<CloudFileEntry[] | null> {
    if (this.disposed) return Promise.resolve(null);
    const requestId = ++this.latestRequestId;
    if (this.pendingResolve) {
      this.pendingResolve(null);
      this.pendingResolve = null;
    }

    if (!this.worker) {
      const result = executeCloudSearch(this.inlineDataset, params);
      return Promise.resolve(this.latestRequestId === requestId ? result : null);
    }

    return new Promise<CloudFileEntry[] | null>((resolve) => {
      this.pendingResolve = resolve;
      this.worker!.postMessage({
        type: 'search',
        requestId,
        query: params.query,
        mode: params.mode,
        currentPath: params.currentPath,
        sortField: params.sortField,
        sortDir: params.sortDir,
        foldersFirst: params.foldersFirst,
        ...(params.remoteEntries ? { remoteEntries: [...params.remoteEntries] } : {}),
      });
    });
  }

  dispose(): void {
    this.disposed = true;
    this.cancelPending();
    if (this.worker) {
      this.worker.onmessage = null;
      this.worker.terminate();
    }
  }
}
