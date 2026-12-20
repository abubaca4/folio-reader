import type { EpubEntryLookup } from '../packages/epubEntries';
import type { EpubPackage } from './package';

export function readSpine(book: EpubPackage, findEntry: EpubEntryLookup) {
  const spineHrefs: string[] = [];
  for (const id of book.spineIds) {
    const item = book.manifest.get(id);
    if (item) spineHrefs.push(item.path);
  }
  if (!spineHrefs.length) throw new Error('Invalid EPUB: no linear spine entries');

  const chapterWeights = spineHrefs.map((href) =>
    Math.max(400, Math.round((findEntry(href)?.uncompressedSize ?? 1500) * 0.55))
  );
  return { spineHrefs, chapterWeights };
}
