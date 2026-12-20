import { publishDeferred } from '@/storage/replacement/deferred';
import { guessMimeFromPath } from './epub/mime';
import { getPlatform } from '@/platform';
import type { LocalFileStore } from '@/platform/types';
import { getAsset, getChapter } from '@/storage/db';
import type { BookMetadata, ChapterRecord, FootnoteRecord } from '@/types/book';
import { escapeAttr, escapeHtml } from '@/utils/xmlSanitize';
import { readZipEntryBlob } from './packages/zipReader';
import { resolvePosixPath } from './packages/paths';
import { readEntryText, withEpubEntries } from './packages/epubEntries';
import { epubChapterRequest, type EpubChapterRequest } from './epubChapterRequest';
import { unpackEpub } from './archive/epubMember';
import { xmlLocalName as localName } from './xml/attributes';
import { SimpleXmlWalker } from './epub/xml';

const ALLOWED_HTML_TAGS = new Set([
  'p',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'div',
  'span',
  'em',
  'i',
  'strong',
  'b',
  'u',
  's',
  'sup',
  'sub',
  'blockquote',
  'pre',
  'code',
  'ul',
  'ol',
  'li',
  'table',
  'thead',
  'tbody',
  'tr',
  'td',
  'th',
  'br',
  'hr',
  'figure',
  'figcaption',
  'section',
]);

const BLOCK_TAGS = new Set([
  'p',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'blockquote',
  'pre',
  'li',
  'table',
  'figure',
  'hr',
]);

const VOID_TAGS = new Set(['br', 'hr', 'img']);

export interface ParsedXhtmlChapter {
  title: string;
  html: string;
  charCount: number;
  blockCount: number;
  referencedAssets: string[];
  footnotes: FootnoteRecord[];
}

export function sanitizeEpubXhtml(
  xhtml: string,
  chapterPath: string,
  pathHash: string
): ParsedXhtmlChapter {
  let inBody = false;
  let skipDepth = 0;
  let inTitleTag = false;
  let docTitle = '';
  let headingCapture = false;
  let headingBuf = '';
  let firstHeading = '';

  const htmlParts: string[] = [];
  const referencedAssets = new Set<string>();
  const footnotes: FootnoteRecord[] = [];
  let charCount = 0;
  let blockCount = 0;
  let blockDepth = 0;

  let footnoteAsideDepth = 0;
  let currentFootnoteId = '';
  let footnoteParts: string[] = [];

  const targetParts = () => (footnoteAsideDepth > 0 ? footnoteParts : htmlParts);

  new SimpleXmlWalker(
    (rawName, attrs) => {
      const local = localName(rawName);
      if (local === 'title' && !inBody) {
        inTitleTag = true;
        return;
      }
      if (local === 'body') {
        inBody = true;
        return;
      }
      if (!inBody) return;

      if (local === 'script' || local === 'style') {
        skipDepth += 1;
        return;
      }
      if (skipDepth > 0) {
        skipDepth += 1;
        return;
      }

      if (footnoteAsideDepth > 0) {
        footnoteAsideDepth += 1;
      } else if (local === 'aside') {
        const epubType = (attrs['epub:type'] ?? '').toLowerCase();
        const role = (attrs.role ?? '').toLowerCase();
        if (
          epubType.includes('footnote') ||
          epubType.includes('endnote') ||
          role === 'doc-footnote'
        ) {
          footnoteAsideDepth = 1;
          currentFootnoteId = attrs.id ?? `fn-${footnotes.length}`;
          footnoteParts = [];
          return;
        }
      }

      if (
        (local === 'h1' || local === 'h2' || local === 'h3') &&
        !firstHeading &&
        footnoteAsideDepth === 0
      ) {
        headingCapture = true;
        headingBuf = '';
      }

      const fragmentId = attrs.id || attrs['xml:id'] || (local === 'a' ? attrs.name : undefined);
      const idAttr = fragmentId ? ` id="${escapeAttr(fragmentId)}"` : '';
      if (local === 'img' || (local === 'image' && (attrs['xlink:href'] || attrs.href))) {
        const src = attrs.src ?? attrs['xlink:href'] ?? attrs.href ?? '';
        if (src && !src.startsWith('data:') && !/^https?:\/\//i.test(src)) {
          const resolved = resolvePosixPath(chapterPath, src);
          if (resolved) {
            referencedAssets.add(resolved);
            const alt = attrs.alt ?? '';
            const blockAttr =
              blockDepth === 0 && footnoteAsideDepth === 0 ? ` data-block="${blockCount++}"` : '';
            targetParts().push(
              `<img data-asset="${escapeAttr(resolved)}" alt="${escapeAttr(alt)}" class="folio-book-image"${idAttr}${blockAttr} />`
            );
          }
        }
        return;
      }

      if (local === 'a') {
        if (attrs.name && attrs.name !== fragmentId) {
          targetParts().push(`<span id="${escapeAttr(attrs.name)}"></span>`);
        }
        const href = attrs.href ?? '';
        const epubType = (attrs['epub:type'] ?? '').toLowerCase();
        const role = (attrs.role ?? '').toLowerCase();
        const isNoteRef =
          epubType.includes('noteref') ||
          role === 'doc-noteref' ||
          href.includes('#fn') ||
          href.includes('#note');
        if (isNoteRef && href) {
          const noteId = href.startsWith('#')
            ? href.slice(1)
            : resolvePosixPath(chapterPath, href) +
              (href.includes('#') ? `#${href.split('#')[1]}` : '');
          targetParts().push(
            `<a href="#fn-${escapeAttr(noteId)}" data-footnote="${escapeAttr(noteId)}" class="folio-footnote-ref"${idAttr}>`
          );
        } else if (/^https?:\/\//i.test(href)) {
          targetParts().push(
            `<a href="${escapeAttr(href)}" target="_blank" rel="noopener noreferrer"${idAttr}>`
          );
        } else {
          targetParts().push(`<a${idAttr}>`);
        }
        return;
      }

      if (ALLOWED_HTML_TAGS.has(local)) {
        let blockAttr = '';
        if (BLOCK_TAGS.has(local) && footnoteAsideDepth === 0) {
          if (blockDepth === 0) {
            blockAttr = ` data-block="${blockCount++}"`;
          }
          if (!VOID_TAGS.has(local)) {
            blockDepth += 1;
          }
        }
        if (VOID_TAGS.has(local)) {
          targetParts().push(`<${local}${idAttr}${blockAttr} />`);
        } else {
          targetParts().push(`<${local}${idAttr}${blockAttr}>`);
        }
      }
    },
    (text) => {
      if (inTitleTag) {
        docTitle += text;
        return;
      }
      if (!inBody || skipDepth > 0) return;
      if (headingCapture) {
        headingBuf += text;
      }
      if (footnoteAsideDepth === 0) {
        charCount += text.length;
      }
      targetParts().push(escapeHtml(text));
    },
    (rawName) => {
      const local = localName(rawName);
      if (local === 'title' && inTitleTag) {
        inTitleTag = false;
        return;
      }
      if (local === 'body') {
        inBody = false;
        return;
      }
      if (!inBody) return;
      if (skipDepth > 0) {
        skipDepth -= 1;
        return;
      }

      if (footnoteAsideDepth > 0) {
        footnoteAsideDepth -= 1;
        if (footnoteAsideDepth === 0) {
          if (currentFootnoteId) {
            footnotes.push({
              pathHash,
              noteId: currentFootnoteId,
              html: footnoteParts.join(''),
            });
          }
          currentFootnoteId = '';
          footnoteParts = [];
          return;
        }
      }

      if ((local === 'h1' || local === 'h2' || local === 'h3') && headingCapture) {
        headingCapture = false;
        if (!firstHeading) {
          firstHeading = headingBuf.replace(/\s+/g, ' ').trim();
        }
      }

      if (local === 'a') {
        targetParts().push('</a>');
        return;
      }

      if (ALLOWED_HTML_TAGS.has(local) && !VOID_TAGS.has(local)) {
        if (BLOCK_TAGS.has(local) && footnoteAsideDepth === 0) {
          blockDepth = Math.max(0, blockDepth - 1);
        }
        targetParts().push(`</${local}>`);
      }
    }
  ).parse(xhtml);

  return {
    title: firstHeading || docTitle.trim(),
    html: htmlParts.join(''),
    charCount,
    blockCount,
    referencedAssets: [...referencedAssets],
    footnotes,
  };
}

/**
 * Loads an EPUB chapter lazily from IndexedDB cache or on-demand from the OPFS `.epub` archive,
 * extracting only that chapter's XHTML and its directly referenced images.
 */
export async function loadEpubChapter(
  book: BookMetadata,
  chapterIndex: number,
  fileStore: LocalFileStore = getPlatform().fileStore
): Promise<ChapterRecord> {
  return readEpubChapter(epubChapterRequest(book, chapterIndex), fileStore);
}

export async function readEpubChapter(
  book: EpubChapterRequest,
  fileStore: LocalFileStore
): Promise<ChapterRecord> {
  const { chapterIndex, spineHref } = book;
  const cached = await getChapter(book.pathHash, chapterIndex);
  if (cached) {
    return cached;
  }

  if (!spineHref) {
    throw new Error(`EPUB spine index ${chapterIndex} out of bounds`);
  }
  if (!book.opfsKey) {
    throw new Error(`EPUB book ${book.pathHash} has no OPFS archive key`);
  }

  const archiveBlob = await fileStore.getFile(book.opfsKey);
  if (!archiveBlob) {
    throw new Error(`Missing OPFS file for EPUB: ${book.opfsKey}`);
  }
  const epubBlob = await unpackEpub(archiveBlob, book.archiveInnerPath, book.zipCodepage);
  if (!epubBlob) {
    throw new Error(`Inner EPUB entry not found: ${book.archiveInnerPath}`);
  }

  return withEpubEntries(epubBlob, async (findEntry) => {
    const chapterEntry = findEntry(spineHref);
    if (!chapterEntry) {
      throw new Error(`Missing EPUB chapter entry: ${spineHref}`);
    }

    const xhtml = await readEntryText(chapterEntry);
    const parsed = sanitizeEpubXhtml(xhtml, spineHref, book.pathHash);

    for (const assetPath of parsed.referencedAssets) {
      const existing = await getAsset(book.pathHash, assetPath);
      if (existing) continue;
      const assetEntry = findEntry(assetPath);
      if (assetEntry) {
        const mime = guessMimeFromPath(assetPath);
        const blob = await readZipEntryBlob(assetEntry, mime);
        // Persist each image before inflating the next (some spines contain entire comics).
        await publishDeferred(book, {
          asset: { pathHash: book.pathHash, assetId: assetPath, mimeType: mime, blob },
        });
      }
    }

    const record: ChapterRecord = {
      pathHash: book.pathHash,
      chapterIndex,
      chapterId: spineHref,
      title: parsed.title || book.fallbackTitle || `Chapter ${chapterIndex + 1}`,
      html: parsed.html,
      charCount: parsed.charCount,
      cumulativeCharOffset: 0,
      blockCount: parsed.blockCount,
    };

    await publishDeferred(book, { chapter: record, notes: parsed.footnotes });
    return record;
  });
}

/**
 * Streams EPUB spine chapters in memory-safe sequence for full-book text search
 * without extracting images or mutating IndexedDB caches.
 */
export async function scanEpubChaptersForSearch(
  book: BookMetadata,
  startChapterIndex: number,
  onChapter: (chapter: ChapterRecord) => boolean | void,
  signal?: AbortSignal,
  fileStore: LocalFileStore = getPlatform().fileStore
): Promise<void> {
  const spineHrefs = book.spineHrefs ?? [];
  if (spineHrefs.length === 0 || !book.opfsKey) return;

  const archiveBlob = await fileStore.getFile(book.opfsKey);
  if (!archiveBlob) return;
  const epubBlob = await unpackEpub(archiveBlob, book.archiveInnerPath, book.zipCodepage);
  if (!epubBlob) return;

  return withEpubEntries(epubBlob, async (findEntry) => {
    const total = spineHrefs.length;

    for (let step = 0; step < total; step++) {
      if (signal?.aborted) break;
      const chapterIndex = (startChapterIndex + step) % total;
      const cached = await getChapter(book.pathHash, chapterIndex);
      if (cached) {
        const shouldContinue = onChapter(cached);
        if (shouldContinue === false) break;
        continue;
      }

      const spineHref = spineHrefs[chapterIndex];
      if (!spineHref) continue;
      const entry = findEntry(spineHref);
      if (!entry) continue;

      const xhtml = await readEntryText(entry);
      const parsed = sanitizeEpubXhtml(xhtml, spineHref, book.pathHash);
      const record: ChapterRecord = {
        pathHash: book.pathHash,
        chapterIndex,
        chapterId: spineHref,
        title: parsed.title || `Chapter ${chapterIndex + 1}`,
        html: parsed.html,
        charCount: parsed.charCount,
        cumulativeCharOffset: 0,
        blockCount: parsed.blockCount,
      };

      const shouldContinue = onChapter(record);
      if (shouldContinue === false) break;
    }
  });
}
