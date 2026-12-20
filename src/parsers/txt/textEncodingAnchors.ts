import type { BookMetadata, BookStateRecord, ReadingAnchor } from '@/types/book';
import type { LocalFileStore } from '@/platform/types';
import { buildChapterMetrics, computeGlobalPercent } from '@/reader/chapterMetrics';

// Count the same UTF-16 units as TxtParser, including CRLF split across reads.
function counter(label: string) {
  const decoder = new TextDecoder(label);
  let previousCR = false;
  return (bytes: Uint8Array) => {
    const text = decoder.decode(bytes, { stream: true });
    if (!text) return 0;
    const skip = previousCR && text.startsWith('\n') ? 1 : 0;
    previousCR = text.endsWith('\r');
    return text.replace(/\r\n/g, '\n').length - skip;
  };
}

export async function translateSyncedAnchors(
  book: BookMetadata,
  state: BookStateRecord,
  store: LocalFileStore
) {
  if (!book.opfsKey) return state;
  let blob = await store.getFile(book.opfsKey);
  if (!blob) return state;
  if (book.archiveInnerPath) {
    const { inspectZipArchive, extractZipEntryBlob } = await import('../archive/zipArchive');
    const entries = await inspectZipArchive(blob, book.zipCodepage);
    const member = entries.find((entry) => entry.decodedPath === book.archiveInnerPath);
    if (!member) return state;
    blob = await extractZipEntryBlob(blob, member.entryIndex);
  }
  return remapTextAnchors(blob, book, book, state);
}

function groupTargets(
  previous: BookMetadata,
  previousEncoding: string,
  nextEncoding: string,
  state: BookStateRecord
) {
  const before = buildChapterMetrics(previous);
  const anchors: ReadingAnchor[] = (state.bookmarks ?? []).map((mark) => mark.anchor);
  if (state.anchor) anchors.push(state.anchor);
  const groups = new Map<string, Target[]>();
  for (const anchor of anchors) {
    const encoding = anchor.textEncoding ?? previousEncoding;
    if (encoding === nextEncoding) continue;
    let label: string;
    try {
      label = new TextDecoder(encoding).encoding;
    } catch {
      continue;
    }
    const group = groups.get(label) ?? [];
    const offset =
      anchor.textOffset ?? (before.cumulativeStarts[anchor.chapterIndex] ?? 0) + anchor.charOffset;
    if (!Number.isSafeInteger(offset) || offset < 0) continue;
    group.push({ anchor, offset });
    groups.set(label, group);
  }
  return groups;
}

// Anchors may have been made offline after a decoder change on another device.
// Use the decoder at capture time, not the ordering of the devices' clocks.
export async function remapTextAnchors(
  blob: Blob,
  previous: BookMetadata,
  next: BookMetadata,
  state: BookStateRecord
): Promise<BookStateRecord> {
  if (!previous.textEncoding || !next.textEncoding) return state;
  const groups = groupTargets(previous, previous.textEncoding, next.textEncoding, state);
  for (const [label, group] of groups) {
    await translateGroup(
      blob,
      label,
      next,
      group.sort((a, b) => a.offset - b.offset)
    );
  }
  return { ...state, percent: state.anchor?.globalPercent ?? state.percent };
}

interface Target {
  anchor: ReadingAnchor;
  offset: number;
}

// Walk both decoders over the same byte stream. Only read as far as the last mark.
async function translateGroup(blob: Blob, from: string, next: BookMetadata, targets: Target[]) {
  const after = buildChapterMetrics(next);
  const oldCount = counter(from);
  const newCount = counter(next.textEncoding!);
  let oldPos = 0;
  let newPos = 0;
  let segment = 0;
  let target = 0;
  function recordReached() {
    while (target < targets.length && targets[target]!.offset <= oldPos) {
      const { anchor } = targets[target++]!;
      while (segment + 1 < after.chapterCount && after.cumulativeStarts[segment + 1]! <= newPos)
        segment++;
      const charOffset = Math.max(0, newPos - after.cumulativeStarts[segment]!);
      Object.assign(anchor, {
        chapterIndex: segment,
        chapterId: next.chapterIds![segment],
        charOffset,
        contextBefore: '',
        contextAfter: '',
        textEncoding: next.textEncoding,
        textOffset: newPos,
        updatedAt: Math.max(anchor.updatedAt, next.textEncodingUpdatedAt ?? 0),
        globalPercent: computeGlobalPercent(after, segment, charOffset / after.weights[segment]!),
      });
    }
  }
  recordReached();
  const step = 64 * 1024;
  for (let start = 0; start < blob.size && target < targets.length; start += step) {
    const bytes = new Uint8Array(await blob.slice(start, start + step).arrayBuffer());
    for (let i = 0; i < bytes.length && target < targets.length;) {
      const distance = targets[target]!.offset - oldPos;
      // Approach each boundary incrementally to allow for a partial multibyte character.
      const end = Math.min(bytes.length, i + Math.max(1, distance - 4));
      const part = bytes.subarray(i, end);
      oldPos += oldCount(part);
      newPos += newCount(part);
      i = end;
      recordReached();
    }
  }
  if (target < targets.length) {
    oldPos = Infinity;
    newPos = next.totalChars;
    recordReached();
  }
}
