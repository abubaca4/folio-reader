import type { BookSourceProvider, CloudFileEntry } from '@/storage/providers';
import {
  fallbackCatalogMetadata,
  type HeaderInfo,
  stripStem,
  type ExtractedCloudBookMetadata,
} from './catalogMetadata';
import { runWorkerCatalogHeader } from './workerQueries';

/** A stream-only FB2 (or a server ignoring Range) needs only its first few pages. */
function sequentialPages(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  let remainder: Uint8Array | undefined;
  let position = 0;
  async function consume(length: number) {
    const bytes = new Uint8Array(length);
    let used = 0;
    while (used < length) {
      if (!remainder?.length) {
        const next = await reader.read();
        if (next.done) break;
        remainder = next.value;
      }
      const part = remainder.subarray(0, length - used);
      bytes.set(part, used);
      remainder = remainder.subarray(part.length);
      used += part.length;
    }
    position += used;
    return bytes.subarray(0, used);
  }
  return {
    async read(start: number, length: number) {
      if (start < position) throw new Error('Non-sequential FB2 header request');
      if (start > position) await consume(start - position);
      return new Blob([await consume(length)]);
    },
    async close() {
      try {
        await reader.cancel();
      } catch {
        /* The provider may already have aborted. */
      }
      reader.releaseLock();
    },
  };
}

export async function extractCloudBookHeaderMetadata(
  provider: BookSourceProvider,
  entry: CloudFileEntry,
  signal?: AbortSignal
): Promise<ExtractedCloudBookMetadata> {
  const name = entry.name.trim().toLowerCase();
  const kind = name.endsWith('.fb2')
    ? 'fb2'
    : name.endsWith('.fb3')
      ? 'fb3'
      : name.endsWith('.epub')
        ? 'epub'
        : name.endsWith('.zip')
          ? 'fb2.zip'
          : null;
  if (!kind)
    return {
      ...fallbackCatalogMetadata(entry.name),
      ...(stripStem(entry.name) === entry.name && { format: 'file' }),
    };
  const info: HeaderInfo = { kind, fileName: entry.name, size: entry.size };
  return readHeader(provider, entry.relativePath, info, signal);
}

async function readHeader(
  provider: BookSourceProvider,
  path: string,
  info: HeaderInfo,
  signal?: AbortSignal
) {
  const { kind, size } = info;
  const fullStream = () => provider.downloadFileStream(path, signal);
  let streamPages: ReturnType<typeof sequentialPages> | undefined;
  let fullArchive: Blob | undefined;
  // The worker chooses offsets, never a provider, account, URL, headers or path.
  const read = async (start: number, length: number): Promise<Blob> => {
    signal?.throwIfAborted();
    if (!fullArchive && !streamPages) {
      const response = provider.downloadFileRange
        ? await provider.downloadFileRange(path, {
            startByte: start,
            endByte: start + length - 1,
            signal,
          })
        : { status: 200, stream: await fullStream() };
      if (response.status === 206) return new Response(response.stream).blob();
      if (response.status !== 200) throw new Error(`Unexpected range response: ${response.status}`);
      if (kind === 'fb2') streamPages = sequentialPages(response.stream);
      else fullArchive = await new Response(response.stream).blob();
    }
    return streamPages
      ? streamPages.read(start, length)
      : fullArchive!.slice(start, start + length);
  };
  try {
    signal?.throwIfAborted();
    if (kind === 'fb2' || (provider.downloadFileRange && size > 0)) {
      try {
        const result = await runWorkerCatalogHeader(info, read);
        signal?.throwIfAborted();
        return result;
      } catch (error) {
        signal?.throwIfAborted();
        if (kind === 'fb2' || (error instanceof Error && error.name === 'AbortError')) throw error;
        // ZIP range reads can fail on servers with incomplete range support.
      }
    }
    fullArchive ??= await new Response(await fullStream()).blob();
    const result = await runWorkerCatalogHeader(info, fullArchive);
    signal?.throwIfAborted();
    return result;
  } finally {
    await streamPages?.close();
  }
}
