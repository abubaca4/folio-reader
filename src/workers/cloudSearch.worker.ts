import {
  type CloudSearchDataset,
  type CloudSearchWorkerInboundMessage,
  type CloudSearchWorkerOutboundMessage,
  createCloudSearchDataset,
  executeCloudSearch,
} from './cloudSearchCore';

let dataset: CloudSearchDataset = createCloudSearchDataset([], []);

const ctx = globalThis as unknown as {
  onmessage: ((event: MessageEvent<CloudSearchWorkerInboundMessage>) => void) | null;
  postMessage: (message: CloudSearchWorkerOutboundMessage) => void;
};

ctx.onmessage = (event) => {
  const msg = event.data;
  if (!msg) return;

  if (msg.type === 'setDataset') {
    dataset = createCloudSearchDataset(msg.fileEntries, msg.catalogEntries);
    return;
  }

  if (msg.type === 'search') {
    const entries = executeCloudSearch(dataset, {
      query: msg.query,
      mode: msg.mode,
      currentPath: msg.currentPath,
      sortField: msg.sortField,
      sortDir: msg.sortDir,
      foldersFirst: msg.foldersFirst,
      remoteEntries: msg.remoteEntries,
    });
    ctx.postMessage({
      type: 'searchResult',
      requestId: msg.requestId,
      entries,
    });
  }
};
