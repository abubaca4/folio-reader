import { getPlatform } from '@/platform';
import { getCloudSyncEngine } from '@/sync/currentEngine';
import { upsertLocalProgressIndexForBook } from '@/sync/localHistory';
import type { BookMetadata } from '@/types/book';
import { runIngest } from '../import/runIngest';

export async function editTextEncoding(meta: BookMetadata, signal?: AbortSignal) {
  const updated = await reparseCachedBook(meta, true, signal);
  await upsertLocalProgressIndexForBook(updated.pathHash);
  const engine = getCloudSyncEngine();
  if (engine) {
    await engine.markProgressIndexDirty();
    void engine.flushIfDirty().catch(() => {});
  }
  return updated;
}

export async function reparseCachedBook(
  meta: BookMetadata,
  edit: boolean,
  signal?: AbortSignal
): Promise<BookMetadata> {
  if (!meta.opfsKey || !(await getPlatform().fileStore.exists(meta.opfsKey))) {
    if (edit) throw new Error('Source no longer cached');
    return meta;
  }

  const archiveBasePath =
    meta.archiveInnerPath && meta.relativePath.includes('::')
      ? meta.relativePath.slice(0, meta.relativePath.indexOf('::'))
      : meta.relativePath;
  const fileName = meta.archiveInnerPath
    ? archiveBasePath.split('/').pop() || meta.opfsKey
    : meta.fileName;

  const result = await runIngest(
    {
      expectedEdition: {
        pathHash: meta.pathHash,
        opfsKey: meta.opfsKey,
        addedAt: meta.addedAt,
        parserVersion: meta.parserVersion,
        cacheGeneration: meta.cacheGeneration,
      },
      opfsKey: meta.opfsKey,
      relativePath: archiveBasePath,
      fileName,
      zipCodepage: meta.zipCodepage,
      archiveInnerPath: meta.archiveInnerPath,
      encodingAction: meta.format === 'txt' ? (edit ? 'edit' : 'refresh') : undefined,
    },
    undefined,
    edit,
    signal
  );

  return result.kind === 'book' ? result.metadata : meta;
}
