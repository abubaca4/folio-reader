import { type Entry, type FileEntry, TextWriter } from '@zip.js/zip.js';
import { decodeArchivePath, normalizeArchiveSlashes, stripArchiveRoot } from './paths';
import { withZipReader } from './zipReader';

export type EpubEntryLookup = (targetPath: string) => FileEntry | undefined;

function normalizeEntryPath(path: string): string {
  return stripArchiveRoot(normalizeArchiveSlashes(path));
}

function createEntryLookup(entries: Entry[]): EpubEntryLookup {
  const map = new Map<string, FileEntry>();
  for (const entry of entries) {
    if (entry.directory) continue;
    const path = normalizeEntryPath(entry.filename);
    map.set(path, entry);
    map.set(decodeArchivePath(path), entry);
    map.set(path.toLowerCase(), entry);
  }
  return (targetPath) => {
    const path = normalizeEntryPath(targetPath);
    return (
      map.get(path) ??
      map.get(normalizeEntryPath(decodeArchivePath(path))) ??
      map.get(path.toLowerCase())
    );
  };
}

export function withEpubEntries<T>(
  blob: Blob,
  read: (find: EpubEntryLookup) => Promise<T>
): Promise<T> {
  return withZipReader(blob, async (reader) => read(createEntryLookup(await reader.getEntries())));
}

export function readEntryText(entry: FileEntry, signal?: AbortSignal): Promise<string> {
  return entry.getData(new TextWriter(), { signal });
}
