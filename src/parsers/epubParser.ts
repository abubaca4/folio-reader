import {
  BlobReader,
  BlobWriter,
  configure,
  type Entry,
  TextWriter,
  ZipReader,
} from '@zip.js/zip.js';
import { getPlatform } from '@/platform';
import type { LocalFileStore } from '@/platform/types';
import {
  getAsset,
  getChapter,
  putAssetsBatch,
  putBookMetadata,
  putChaptersBatch,
  putFootnotesBatch,
} from '@/storage/db';
import type { BookMetadata, ChapterRecord, FootnoteRecord, TocItem } from '@/types/book';
import { normalizeBookLanguage } from '@/utils/bookLanguage';
import { escapeAttr, escapeHtml, resolvePosixPath } from '@/utils/xmlSanitize';
import { epubChapterRequest, type EpubChapterRequest } from './epubChapterRequest';
import { type BookFormatParser, PARSER_VERSION, type ParseContext } from './registry';
import { extractZipEntryBlob, inspectZipArchive } from './zipArchive';

let zipConfigured = false;
function ensureZipConfigured(): void {
  if (!zipConfigured) {
    configure({ useWebWorkers: false });
    zipConfigured = true;
  }
}

interface ManifestItem {
  id: string;
  href: string;
  fullPath: string;
  mediaType: string;
  properties: string;
}

function normalizeEntryKey(p: string): string {
  return decodeURIComponent(p).replace(/\\/g, '/').replace(/^\/+/, '');
}

function buildEntryLookup(entries: Entry[]): Map<string, Entry> {
  const map = new Map<string, Entry>();
  for (const e of entries) {
    if (e.directory) continue;
    const norm = e.filename.replace(/\\/g, '/').replace(/^\/+/, '');
    map.set(norm, e);
    try {
      map.set(decodeURIComponent(norm), e);
    } catch {
      // Ignore malformed URI sequences in entry names.
    }
    map.set(norm.toLowerCase(), e);
  }
  return map;
}

function findEntry(lookup: Map<string, Entry>, targetPath: string): Entry | undefined {
  const clean = targetPath.replace(/\\/g, '/').replace(/^\/+/, '');
  return (
    lookup.get(clean) ?? lookup.get(normalizeEntryKey(clean)) ?? lookup.get(clean.toLowerCase())
  );
}

async function readEntryText(entry: Entry): Promise<string> {
  if (entry.directory || !entry.getData) {
    throw new Error(`Cannot read ZIP entry: ${entry.filename}`);
  }
  return entry.getData(new TextWriter());
}

async function readEntryBlob(entry: Entry, mimeType: string): Promise<Blob> {
  if (entry.directory || !entry.getData) {
    throw new Error(`Cannot read ZIP entry: ${entry.filename}`);
  }
  return entry.getData(new BlobWriter(mimeType));
}

function guessMimeFromPath(filePath: string): string {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  if (lower.endsWith('.xhtml') || lower.endsWith('.html')) return 'application/xhtml+xml';
  return 'application/octet-stream';
}

function parseContainerOpfPath(xml: string): string {
  const match = xml.match(/full-path\s*=\s*["']([^"']+)["']/i);
  if (!match?.[1]) {
    throw new Error('Invalid EPUB: META-INF/container.xml missing rootfile full-path');
  }
  return match[1].replace(/^\/+/, '');
}

interface ParsedOpf {
  title?: string;
  authors: string[];
  language?: string;
  year?: string;
  series?: string;
  genres: string[];
  annotation?: string;
  coverFullPath?: string;
  spineHrefs: string[];
  navFullPath?: string;
  ncxFullPath?: string;
  manifestById: Map<string, ManifestItem>;
}

function parseOpfXml(xml: string, opfPath: string): ParsedOpf {
  // Lightweight regex/DOM-free parser using DOMParser-free Saxes? We can use SaxesParser synchronously!
  // Let's keep synchronous parsing via SaxesParser from 'saxes'.
  const manifestById = new Map<string, ManifestItem>();
  const spineIdRefs: string[] = [];
  const authors: string[] = [];
  const genres: string[] = [];
  let title: string | undefined;
  let language: string | undefined;
  let year: string | undefined;
  let series: string | undefined;
  let annotation: string | undefined;
  let coverIdFromMeta: string | undefined;
  let spineTocId: string | undefined;

  // Dynamic import isn't needed; SaxesParser is already bundled with FB2 parser.
  // Use simple tag extraction with SaxesParser.
  const tagStack: string[] = [];
  let captureTag: string | null = null;
  let captureBuf = '';
  let metaProperty = '';

  const parser = new SimpleXmlWalker(
    (name, attrs) => {
      const local = localName(name);
      tagStack.push(local);
      if (local === 'item') {
        const id = attrs.id ?? '';
        const href = attrs.href ?? '';
        const mediaType = attrs['media-type'] ?? '';
        const properties = attrs.properties ?? '';
        if (id && href) {
          let decodedHref = href;
          try {
            decodedHref = decodeURIComponent(href);
          } catch {
            // keep raw href
          }
          manifestById.set(id, {
            id,
            href: decodedHref,
            fullPath: resolvePosixPath(opfPath, decodedHref, true),
            mediaType,
            properties,
          });
        }
      } else if (local === 'spine') {
        spineTocId = attrs.toc;
      } else if (local === 'itemref') {
        const idref = attrs.idref;
        if (idref && attrs.linear !== 'no') {
          spineIdRefs.push(idref);
        }
      } else if (local === 'meta') {
        if (attrs.name === 'cover' && attrs.content) {
          coverIdFromMeta = attrs.content;
        }
        if (attrs.property === 'belongs-to-collection') {
          metaProperty = 'belongs-to-collection';
          captureTag = 'meta';
          captureBuf = '';
        }
      } else if (
        local === 'title' ||
        local === 'creator' ||
        local === 'language' ||
        local === 'date' ||
        local === 'subject' ||
        local === 'description'
      ) {
        captureTag = local;
        captureBuf = '';
      }
    },
    (text) => {
      if (captureTag) {
        captureBuf += text;
      }
    },
    (name) => {
      const local = localName(name);
      tagStack.pop();
      if (captureTag === local) {
        const val = captureBuf.trim();
        if (val) {
          if (local === 'title' && !title) title = val;
          else if (local === 'creator') authors.push(val);
          else if (local === 'language' && !language) language = normalizeBookLanguage(val);
          else if (local === 'date' && !year) year = val.slice(0, 10);
          else if (local === 'subject') genres.push(val);
          else if (local === 'description' && !annotation) annotation = val;
          else if (local === 'meta' && metaProperty === 'belongs-to-collection' && !series) {
            series = val;
          }
        }
        captureTag = null;
        captureBuf = '';
        metaProperty = '';
      }
    }
  );
  parser.parse(xml);

  const spineHrefs: string[] = [];
  for (const idref of spineIdRefs) {
    const item = manifestById.get(idref);
    if (item) {
      spineHrefs.push(item.fullPath);
    }
  }

  let navFullPath: string | undefined;
  let ncxFullPath: string | undefined;
  let coverFullPath: string | undefined;

  for (const item of manifestById.values()) {
    const props = item.properties.split(/\s+/);
    if (!navFullPath && props.includes('nav')) {
      navFullPath = item.fullPath;
    }
    if (!coverFullPath && props.includes('cover-image')) {
      coverFullPath = item.fullPath;
    }
    if (!ncxFullPath && (item.id === spineTocId || item.mediaType === 'application/x-dtbncx+xml')) {
      ncxFullPath = item.fullPath;
    }
  }

  if (!coverFullPath && coverIdFromMeta) {
    coverFullPath = manifestById.get(coverIdFromMeta)?.fullPath;
  }

  return {
    title,
    authors,
    language,
    year,
    series,
    genres,
    annotation,
    coverFullPath,
    spineHrefs,
    navFullPath,
    ncxFullPath,
    manifestById,
  };
}

import { SaxesParser } from 'saxes';

function localName(tagName: string): string {
  const idx = tagName.indexOf(':');
  return (idx >= 0 ? tagName.slice(idx + 1) : tagName).toLowerCase();
}

class SimpleXmlWalker {
  private readonly saxes: SaxesParser;

  constructor(
    onOpen: (name: string, attrs: Record<string, string>) => void,
    onText: (text: string) => void,
    onClose: (name: string) => void
  ) {
    this.saxes = new SaxesParser({ xmlns: false, position: false });
    this.saxes.on('error', () => {
      // Recover from minor XML quirks in real-world EPUB metadata/XHTML.
    });
    this.saxes.on('opentag', (tag) => {
      onOpen(tag.name, tag.attributes as Record<string, string>);
    });
    this.saxes.on('text', onText);
    this.saxes.on('closetag', (tag) => {
      onClose(tag.name);
    });
  }

  parse(xml: string): void {
    this.saxes.write(xml);
    this.saxes.close();
  }
}

function mapHrefToSpineIndex(
  href: string,
  baseFilePath: string,
  spineHrefs: string[]
): { chapterIndex: number; anchorId?: string } {
  const [rawPath, fragment] = href.split('#');
  let cleanPath = rawPath ?? '';
  try {
    cleanPath = decodeURIComponent(cleanPath);
  } catch {
    // ignore
  }
  const resolved = cleanPath ? resolvePosixPath(baseFilePath, cleanPath, true) : baseFilePath;
  let idx = spineHrefs.indexOf(resolved);
  if (idx < 0) {
    const lower = resolved.toLowerCase();
    idx = spineHrefs.findIndex((s) => s.toLowerCase() === lower);
  }
  return {
    chapterIndex: Math.max(0, idx),
    anchorId: fragment || undefined,
  };
}

function parseNavToc(navXml: string, navPath: string, spineHrefs: string[]): TocItem[] {
  const root: TocItem[] = [];
  const stack: TocItem[] = [];
  let inTocNav = false;
  let navDepth = 0;
  let inAnchor = false;
  let currentHref = '';
  let currentLabel = '';
  let idCounter = 0;

  new SimpleXmlWalker(
    (name, attrs) => {
      const local = localName(name);
      if (local === 'nav') {
        const epubType = attrs['epub:type'] ?? attrs.type ?? '';
        const role = attrs.role ?? '';
        if (epubType.split(/\s+/).includes('toc') || role === 'doc-toc' || !inTocNav) {
          if (epubType.split(/\s+/).includes('toc') || role === 'doc-toc') {
            inTocNav = true;
            navDepth = 1;
          }
        } else if (inTocNav) {
          navDepth += 1;
        }
        return;
      }
      if (!inTocNav) return;

      if (local === 'li') {
        const item: TocItem = {
          id: `epub-toc-${idCounter++}`,
          title: '',
          chapterIndex: 0,
          children: [],
        };
        const parent = stack[stack.length - 1];
        if (parent) {
          parent.children.push(item);
        } else {
          root.push(item);
        }
        stack.push(item);
      } else if (local === 'a' && stack.length > 0) {
        inAnchor = true;
        currentHref = attrs.href ?? '';
        currentLabel = '';
      }
    },
    (text) => {
      if (inTocNav && inAnchor) {
        currentLabel += text;
      }
    },
    (name) => {
      const local = localName(name);
      if (local === 'nav' && inTocNav) {
        navDepth -= 1;
        if (navDepth <= 0) {
          inTocNav = false;
        }
        return;
      }
      if (!inTocNav) return;
      if (local === 'a' && inAnchor) {
        inAnchor = false;
        const top = stack[stack.length - 1];
        if (top && !top.title) {
          top.title = currentLabel.replace(/\s+/g, ' ').trim();
          const mapped = mapHrefToSpineIndex(currentHref, navPath, spineHrefs);
          top.chapterIndex = mapped.chapterIndex;
          top.anchorId = mapped.anchorId;
        }
      } else if (local === 'li' && stack.length > 0) {
        const finished = stack.pop()!;
        if (!finished.title) {
          finished.title = `Chapter ${finished.chapterIndex + 1}`;
        }
      }
    }
  ).parse(navXml);

  return root;
}

function parseNcxToc(ncxXml: string, ncxPath: string, spineHrefs: string[]): TocItem[] {
  const root: TocItem[] = [];
  const stack: TocItem[] = [];
  let inNavLabel = false;
  let inText = false;
  let labelBuf = '';
  let idCounter = 0;

  new SimpleXmlWalker(
    (name, attrs) => {
      const local = localName(name);
      if (local === 'navpoint') {
        const item: TocItem = {
          id: attrs.id || `ncx-${idCounter++}`,
          title: '',
          chapterIndex: 0,
          children: [],
        };
        const parent = stack[stack.length - 1];
        if (parent) {
          parent.children.push(item);
        } else {
          root.push(item);
        }
        stack.push(item);
      } else if (local === 'navlabel') {
        inNavLabel = true;
        labelBuf = '';
      } else if (local === 'text' && inNavLabel) {
        inText = true;
      } else if (local === 'content' && stack.length > 0) {
        const src = attrs.src ?? '';
        const top = stack[stack.length - 1]!;
        const mapped = mapHrefToSpineIndex(src, ncxPath, spineHrefs);
        top.chapterIndex = mapped.chapterIndex;
        top.anchorId = mapped.anchorId;
      }
    },
    (text) => {
      if (inNavLabel && inText) {
        labelBuf += text;
      }
    },
    (name) => {
      const local = localName(name);
      if (local === 'text') {
        inText = false;
      } else if (local === 'navlabel') {
        inNavLabel = false;
        const top = stack[stack.length - 1];
        if (top && !top.title) {
          top.title = labelBuf.replace(/\s+/g, ' ').trim();
        }
      } else if (local === 'navpoint' && stack.length > 0) {
        const finished = stack.pop()!;
        if (!finished.title) {
          finished.title = `Chapter ${finished.chapterIndex + 1}`;
        }
      }
    }
  ).parse(ncxXml);

  return root;
}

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
          const resolved = resolvePosixPath(chapterPath, src, true);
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
            : resolvePosixPath(chapterPath, href, true) +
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

export class EpubParser implements BookFormatParser {
  readonly format = 'epub' as const;
  readonly extensions = ['.epub'] as const;

  canParse(fileName: string): boolean {
    return fileName.toLowerCase().endsWith('.epub');
  }

  /**
   * Random-access initial EPUB open: reads ONLY container.xml, content.opf,
   * TOC (NAV/NCX), and cover image without extracting chapters or body images.
   */
  async ingest(ctx: ParseContext): Promise<BookMetadata> {
    ensureZipConfigured();
    const {
      blob,
      pathHash,
      relativePath,
      fileName,
      fileSize,
      opfsKey,
      archiveInnerPath,
      zipCodepage,
    } = ctx;

    ctx.onProgress?.({ stage: 'parsing', percent: 15 });
    const reader = new ZipReader(new BlobReader(blob), { useWebWorkers: false });

    try {
      const entries = await reader.getEntries();
      const lookup = buildEntryLookup(entries);

      const containerEntry = findEntry(lookup, 'META-INF/container.xml');
      if (!containerEntry) {
        throw new Error('Invalid EPUB: missing META-INF/container.xml');
      }
      const containerXml = await readEntryText(containerEntry);
      const opfPath = parseContainerOpfPath(containerXml);
      const opfEntry = findEntry(lookup, opfPath);
      if (!opfEntry) {
        throw new Error(`Invalid EPUB: missing OPF file at ${opfPath}`);
      }

      ctx.onProgress?.({ stage: 'parsing', percent: 45 });
      const opfXml = await readEntryText(opfEntry);
      const opf = parseOpfXml(opfXml, opfPath);

      let toc: TocItem[] = [];
      if (opf.navFullPath) {
        const navEntry = findEntry(lookup, opf.navFullPath);
        if (navEntry) {
          const navXml = await readEntryText(navEntry);
          toc = parseNavToc(navXml, opf.navFullPath, opf.spineHrefs);
        }
      }
      if (toc.length === 0 && opf.ncxFullPath) {
        const ncxEntry = findEntry(lookup, opf.ncxFullPath);
        if (ncxEntry) {
          const ncxXml = await readEntryText(ncxEntry);
          toc = parseNcxToc(ncxXml, opf.ncxFullPath, opf.spineHrefs);
        }
      }
      if (toc.length === 0) {
        toc = opf.spineHrefs.map((href, idx) => ({
          id: `spine-toc-${idx}`,
          title: href.split('/').pop() ?? `Section ${idx + 1}`,
          chapterIndex: idx,
          children: [],
        }));
      }

      ctx.onProgress?.({ stage: 'parsing', percent: 75 });
      let coverAssetId: string | undefined;
      if (opf.coverFullPath) {
        const coverEntry = findEntry(lookup, opf.coverFullPath);
        if (coverEntry) {
          const mime = guessMimeFromPath(opf.coverFullPath);
          const coverBlob = await readEntryBlob(coverEntry, mime);
          await putAssetsBatch([
            {
              pathHash,
              assetId: opf.coverFullPath,
              mimeType: mime,
              blob: coverBlob,
            },
          ]);
          coverAssetId = opf.coverFullPath;
        }
      }

      const chapterWeights = opf.spineHrefs.map((href) => {
        const entry = findEntry(lookup, href);
        return Math.max(400, Math.round((entry?.uncompressedSize ?? 1500) * 0.55));
      });
      const totalChars = chapterWeights.reduce((acc, w) => acc + w, 0);

      const opfDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/')) : '';
      const now = Date.now();
      const metadata: BookMetadata = {
        pathHash,
        relativePath,
        fileName,
        format: 'epub',
        title: opf.title || fileName.replace(/\.epub$/i, ''),
        authors: opf.authors,
        language: opf.language,
        year: opf.year,
        series: opf.series,
        genres: opf.genres,
        annotation: opf.annotation,
        coverAssetId,
        chapterCount: opf.spineHrefs.length,
        totalChars,
        fileSize,
        parserVersion: PARSER_VERSION,
        isPinned: false,
        lastOpenedAt: ctx.cachedWithoutReading ? 0 : now,
        cachedWithoutReading: ctx.cachedWithoutReading,
        addedAt: now,
        opfsKey,
        archiveInnerPath,
        zipCodepage,
        epubOpfDir: opfDir,
        spineHrefs: opf.spineHrefs,
        chapterWeights,
        chapterIds: opf.spineHrefs,
        toc,
      };

      await putBookMetadata(metadata);
      ctx.onProgress?.({ stage: 'saving', percent: 100 });
      return metadata;
    } finally {
      await reader.close();
    }
  }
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

  let archiveBlob = await fileStore.getFile(book.opfsKey);
  if (!archiveBlob) {
    throw new Error(`Missing OPFS file for EPUB: ${book.opfsKey}`);
  }
  if (book.archiveInnerPath) {
    const entries = await inspectZipArchive(archiveBlob, book.zipCodepage ?? 'auto');
    const inner = entries.find((e) => e.decodedPath === book.archiveInnerPath);
    if (!inner) {
      throw new Error(`Inner EPUB entry not found: ${book.archiveInnerPath}`);
    }
    archiveBlob = await extractZipEntryBlob(archiveBlob, inner.entryIndex);
  }

  ensureZipConfigured();
  const reader = new ZipReader(new BlobReader(archiveBlob), { useWebWorkers: false });
  try {
    const entries = await reader.getEntries();
    const lookup = buildEntryLookup(entries);
    const chapterEntry = findEntry(lookup, spineHref);
    if (!chapterEntry) {
      throw new Error(`Missing EPUB chapter entry: ${spineHref}`);
    }

    const xhtml = await readEntryText(chapterEntry);
    const parsed = sanitizeEpubXhtml(xhtml, spineHref, book.pathHash);

    for (const assetPath of parsed.referencedAssets) {
      const existing = await getAsset(book.pathHash, assetPath);
      if (existing) continue;
      const assetEntry = findEntry(lookup, assetPath);
      if (assetEntry) {
        const mime = guessMimeFromPath(assetPath);
        const blob = await readEntryBlob(assetEntry, mime);
        // Persist each image before inflating the next (some spines contain entire comics).
        await putAssetsBatch([
          {
            pathHash: book.pathHash,
            assetId: assetPath,
            mimeType: mime,
            blob,
          },
        ]);
      }
    }
    if (parsed.footnotes.length > 0) {
      await putFootnotesBatch(parsed.footnotes);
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

    await putChaptersBatch([record]);
    return record;
  } finally {
    await reader.close();
  }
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

  let archiveBlob = await fileStore.getFile(book.opfsKey);
  if (!archiveBlob) return;

  if (book.archiveInnerPath) {
    const entries = await inspectZipArchive(archiveBlob, book.zipCodepage ?? 'auto');
    const inner = entries.find((e) => e.decodedPath === book.archiveInnerPath);
    if (!inner) return;
    archiveBlob = await extractZipEntryBlob(archiveBlob, inner.entryIndex);
  }

  ensureZipConfigured();
  const reader = new ZipReader(new BlobReader(archiveBlob), { useWebWorkers: false });
  try {
    const entries = await reader.getEntries();
    const lookup = buildEntryLookup(entries);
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
      const entry = findEntry(lookup, spineHref);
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
  } finally {
    await reader.close();
  }
}
