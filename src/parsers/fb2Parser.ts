import { putAssetsBatch, putBookMetadata, putChaptersBatch, putFootnotesBatch } from '@/storage/db';
import type {
  AssetRecord,
  BookMetadata,
  ChapterRecord,
  FootnoteRecord,
  TocItem,
} from '@/types/book';
import { normalizeBookLanguage } from '@/utils/bookLanguage';
import { detectXmlEncoding, escapeAttr, escapeHtml } from '@/utils/xmlSanitize';
import { type BookFormatParser, PARSER_VERSION, type ParseContext } from './registry';
import { TolerantXmlStreamParser } from './tolerantXmlStream';

interface SectionFrame {
  id: string;
  title: string;
  firstChapterIndex: number | null;
  tocChildren: TocItem[];
  htmlParts: string[];
  charCount: number;
  blockCount: number;
  hasBodyContent: boolean;
  inTitle: boolean;
  hasCapturedTitle: boolean;
  isImplicitBodyIntro: boolean;
  titleParts: string[];
}

interface AuthorBuilder {
  firstName: string;
  middleName: string;
  lastName: string;
  nickname: string;
}

function getAttr(attrs: Record<string, string>, ...names: string[]): string | undefined {
  for (const name of names) {
    if (attrs[name] !== undefined) return attrs[name];
  }
  // Fallback for arbitrary namespace prefixes like ns0:href
  for (const [k, v] of Object.entries(attrs)) {
    const local = k.includes(':') ? k.slice(k.indexOf(':') + 1) : k;
    if (names.includes(local)) return v;
  }
  return undefined;
}

function stripHashPrefix(ref: string | undefined): string {
  if (!ref) return '';
  return ref.startsWith('#') ? ref.slice(1) : ref;
}

function decodeBase64Chunk(
  input: string,
  carry: string,
  flush: boolean
): { bytes: Uint8Array | null; nextCarry: string } {
  const cleaned = (carry + input).replace(/\s+/g, '');
  if (!cleaned) {
    return { bytes: null, nextCarry: '' };
  }
  let usableLen: number;
  let nextCarry = '';
  if (flush) {
    usableLen = cleaned.length;
  } else {
    usableLen = cleaned.length - (cleaned.length % 4);
    nextCarry = cleaned.slice(usableLen);
  }
  if (usableLen === 0) {
    return { bytes: null, nextCarry };
  }
  const slice = cleaned.slice(0, usableLen);
  const bin = atob(slice);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return { bytes, nextCarry };
}

export class Fb2Parser implements BookFormatParser {
  readonly format = 'fb2' as const;
  readonly extensions = ['.fb2'] as const;

  canParse(fileName: string): boolean {
    return fileName.toLowerCase().endsWith('.fb2');
  }

  async ingest(ctx: ParseContext): Promise<BookMetadata> {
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

    // Inspect XML prolog from first 512 bytes without loading the full file.
    const headBuffer = new Uint8Array(await blob.slice(0, 512).arrayBuffer());
    const encoding = detectXmlEncoding(headBuffer);
    let decoder: TextDecoder;
    try {
      decoder = new TextDecoder(encoding, { fatal: false });
    } catch {
      decoder = new TextDecoder('utf-8', { fatal: false });
    }

    let title = fileName.replace(/\.fb2$/i, '');
    const authors: string[] = [];
    let language: string | undefined;
    let year: string | undefined;
    let series: string | undefined;
    let seriesNumber: string | undefined;
    const genres: string[] = [];
    const annotationParts: string[] = [];
    let coverAssetId: string | undefined;

    const tocRoot: TocItem[] = [];
    const sectionStack: SectionFrame[] = [];
    const chapterWeights: number[] = [];
    const chapterIds: string[] = [];
    let chapterIndexCounter = 0;
    let totalChars = 0;
    let tocIdCounter = 0;

    let chaptersBatch: ChapterRecord[] = [];
    let footnotesBatch: FootnoteRecord[] = [];
    let assetsBatch: AssetRecord[] = [];
    let pendingAssetsBytes = 0;
    const pendingWrites: Promise<void>[] = [];

    const flushChapters = () => {
      if (chaptersBatch.length === 0) return;
      const batch = chaptersBatch;
      chaptersBatch = [];
      pendingWrites.push(putChaptersBatch(batch));
    };

    const flushFootnotes = () => {
      if (footnotesBatch.length === 0) return;
      const batch = footnotesBatch;
      footnotesBatch = [];
      pendingWrites.push(putFootnotesBatch(batch));
    };

    const flushAssets = () => {
      if (assetsBatch.length === 0) return;
      const batch = assetsBatch;
      assetsBatch = [];
      pendingAssetsBytes = 0;
      pendingWrites.push(putAssetsBatch(batch));
    };

    const emitSectionChapter = (frame: SectionFrame) => {
      const html = frame.htmlParts.join('');
      const chIdx = chapterIndexCounter++;
      if (frame.firstChapterIndex === null) {
        frame.firstChapterIndex = chIdx;
      }
      const chapterId = frame.id || `sec-${chIdx}`;
      const record: ChapterRecord = {
        pathHash,
        chapterIndex: chIdx,
        chapterId,
        title: frame.title || title,
        html,
        charCount: frame.charCount,
        cumulativeCharOffset: totalChars,
        blockCount: frame.blockCount,
      };
      totalChars += frame.charCount;
      chapterWeights.push(Math.max(1, frame.charCount));
      chapterIds.push(chapterId);
      chaptersBatch.push(record);
      frame.htmlParts = [];
      frame.charCount = 0;
      frame.blockCount = 0;
      frame.hasBodyContent = false;
      if (chaptersBatch.length >= 10) {
        flushChapters();
      }
    };

    // Parser state flags
    let inTitleInfo = false;
    let inBookTitle = false;
    let inLang = false;
    let inDate = false;
    let inGenre = false;
    let inAnnotation = false;
    let inCoverpage = false;
    let currentAuthor: AuthorBuilder | null = null;
    let authorField: keyof AuthorBuilder | null = null;

    const flushCurrentAuthor = () => {
      if (!currentAuthor) return;
      const full = [
        currentAuthor.firstName.trim(),
        currentAuthor.middleName.trim(),
        currentAuthor.lastName.trim(),
      ]
        .filter(Boolean)
        .join(' ');
      const finalName = full || currentAuthor.nickname.trim();
      if (finalName) authors.push(finalName);
      currentAuthor = { firstName: '', middleName: '', lastName: '', nickname: '' };
      authorField = null;
    };

    let bodyDepth = 0;
    let bodyMode: 'none' | 'main' | 'notes' = 'none';
    let seenMainBody = false;
    let rootName: string | undefined;
    let readableBody = false;
    let frontMatterEmitted = false;

    const emitFrontMatterIfApplicable = () => {
      if (frontMatterEmitted) return;
      frontMatterEmitted = true;
      const annotationHtml = annotationParts.join('').trim();
      if (!coverAssetId && !annotationHtml && !series) {
        return;
      }

      const blocks: string[] = [];
      let blockIdx = 0;
      let textChars = title.length;

      if (coverAssetId) {
        blocks.push(
          `<div class="fb2-front-cover" data-block="${blockIdx++}"><img data-asset="${escapeAttr(coverAssetId)}" alt="${escapeAttr(title)}" class="folio-book-image fb2-cover-image" /></div>`
        );
      }

      const detailsParts: string[] = [];
      detailsParts.push(
        `<h1 class="fb2-front-title" data-block="${blockIdx++}">${escapeHtml(title)}</h1>`
      );
      if (authors.length > 0) {
        const authorLine = authors.join(', ');
        detailsParts.push(
          `<p class="fb2-front-authors" data-block="${blockIdx++}">${escapeHtml(authorLine)}</p>`
        );
        textChars += authorLine.length;
      }
      if (annotationHtml) {
        detailsParts.push(
          `<div class="fb2-front-annotation" data-block="${blockIdx++}">${annotationHtml}</div>`
        );
        textChars += annotationHtml.replace(/<[^>]+>/g, '').length;
      }
      if (series) {
        const seriesLine = seriesNumber ? `${series} • ${seriesNumber}` : series;
        detailsParts.push(
          `<p class="fb2-front-series" data-block="${blockIdx++}">${escapeHtml(seriesLine)}</p>`
        );
        textChars += seriesLine.length;
      }
      blocks.push(`<div class="fb2-front-details">${detailsParts.join('')}</div>`);

      const chIdx = chapterIndexCounter++;
      const chapterId = 'front-matter';
      const charCount = Math.max(1, textChars);
      const record: ChapterRecord = {
        pathHash,
        chapterIndex: chIdx,
        chapterId,
        title,
        html: blocks.join(''),
        charCount,
        cumulativeCharOffset: totalChars,
        blockCount: blockIdx,
      };
      totalChars += charCount;
      chapterWeights.push(charCount);
      chapterIds.push(chapterId);
      chaptersBatch.push(record);
      tocRoot.push({
        id: `toc-${tocIdCounter++}`,
        title,
        chapterIndex: chIdx,
        anchorId: chapterId,
        children: [],
      });
      if (chaptersBatch.length >= 10) {
        flushChapters();
      }
    };

    // Footnote section state
    let noteSectionDepth = 0;
    let currentNoteId: string | null = null;
    let currentNoteTitleParts: string[] = [];
    let currentNoteInTitle = false;
    let currentNoteHtmlParts: string[] = [];

    // Binary streaming state
    let inBinary = false;
    let binaryId = '';
    let binaryContentType = 'application/octet-stream';
    let binaryCarry = '';
    let binaryChunks: ArrayBuffer[] = [];
    let binaryByteLen = 0;

    // Inline / block formatting stack within main body or notes
    const tagStack: string[] = [];
    let activeTarget: 'none' | 'annotation' | 'title' | 'body' | 'note' | 'noteTitle' = 'none';
    let activeHtmlTarget: string[] | null = null;
    let blockDepth = 0;

    const appendHtml = (html: string) => {
      if (activeHtmlTarget) {
        activeHtmlTarget.push(html);
      }
    };

    const updateActiveTarget = () => {
      if (inAnnotation) {
        activeTarget = 'annotation';
        activeHtmlTarget = annotationParts;
        return;
      }
      if (bodyMode === 'notes' && currentNoteId) {
        if (currentNoteInTitle) {
          activeTarget = 'noteTitle';
          activeHtmlTarget = currentNoteTitleParts;
        } else {
          activeTarget = 'note';
          activeHtmlTarget = currentNoteHtmlParts;
        }
        return;
      }
      if (bodyMode === 'main') {
        const top = sectionStack[sectionStack.length - 1];
        if (top) {
          if (top.inTitle) {
            activeTarget = 'title';
            activeHtmlTarget = top.titleParts;
          } else {
            activeTarget = 'body';
            activeHtmlTarget = top.htmlParts;
          }
          return;
        }
      }
      activeTarget = 'none';
      activeHtmlTarget = null;
    };

    const FB2_VOID_TAGS = new Set(['empty-line', 'image']);

    const handleOpenTag = (rawTagName: string, attrs: Record<string, string>) => {
      const name = rawTagName.toLowerCase();
      rootName ??= name;
      tagStack.push(name);

      if (name === 'binary') {
        inBinary = true;
        binaryId = getAttr(attrs, 'id') ?? '';
        binaryContentType = getAttr(attrs, 'content-type') ?? 'application/octet-stream';
        binaryCarry = '';
        binaryChunks = [];
        binaryByteLen = 0;
        return;
      }

      if (name === 'title-info') {
        inTitleInfo = true;
        return;
      }

      if (inTitleInfo) {
        if (name === 'book-title') {
          inBookTitle = true;
          title = '';
          return;
        }
        if (name === 'author') {
          if (currentAuthor) {
            flushCurrentAuthor();
          } else {
            currentAuthor = { firstName: '', middleName: '', lastName: '', nickname: '' };
          }
          authorField = null;
          return;
        }
        if (currentAuthor) {
          if (name === 'first-name') {
            if (currentAuthor.firstName || currentAuthor.lastName || currentAuthor.nickname) {
              flushCurrentAuthor();
            }
            authorField = 'firstName';
          } else if (name === 'middle-name') {
            if (currentAuthor.middleName) {
              flushCurrentAuthor();
            }
            authorField = 'middleName';
          } else if (name === 'last-name') {
            if (currentAuthor.lastName) {
              flushCurrentAuthor();
            }
            authorField = 'lastName';
          } else if (name === 'nickname') {
            if (currentAuthor.nickname) {
              flushCurrentAuthor();
            }
            authorField = 'nickname';
          }
          return;
        }
        if (name === 'lang') {
          inLang = true;
          return;
        }
        if (name === 'date') {
          inDate = true;
          const val = getAttr(attrs, 'value');
          if (val && !year) year = val;
          return;
        }
        if (name === 'genre') {
          inGenre = true;
          genres.push('');
          return;
        }
        if (name === 'sequence') {
          if (!series) {
            series = getAttr(attrs, 'name');
            seriesNumber = getAttr(attrs, 'number');
          }
          return;
        }
        if (name === 'annotation') {
          inAnnotation = true;
          updateActiveTarget();
          return;
        }
        if (name === 'coverpage') {
          inCoverpage = true;
          return;
        }
        if (inCoverpage && name === 'image') {
          const href = stripHashPrefix(getAttr(attrs, 'l:href', 'xlink:href', 'href'));
          if (href && !coverAssetId) {
            coverAssetId = href;
          }
          return;
        }
      }

      if (name === 'body') {
        bodyDepth += 1;
        const bodyName = (getAttr(attrs, 'name') ?? '').toLowerCase();
        if (bodyName === 'notes' || bodyName === 'comments') {
          bodyMode = 'notes';
        } else if (!seenMainBody) {
          seenMainBody = true;
          emitFrontMatterIfApplicable();
          bodyMode = 'main';
        } else {
          // Additional non-note body: append to main reading flow.
          bodyMode = 'main';
        }
        return;
      }

      if (bodyMode === 'notes') {
        if (name === 'section') {
          noteSectionDepth += 1;
          if (noteSectionDepth === 1) {
            currentNoteId = getAttr(attrs, 'id') ?? '';
            currentNoteTitleParts = [];
            currentNoteHtmlParts = [];
            currentNoteInTitle = false;
            updateActiveTarget();
            return;
          }
        }
        if (currentNoteId && name === 'title') {
          currentNoteInTitle = true;
          updateActiveTarget();
          return;
        }
      }

      if (bodyMode === 'main' && name === 'section') {
        const parent = sectionStack[sectionStack.length - 1];
        if (parent?.isImplicitBodyIntro) {
          // Close the implicit body-level intro before starting the first real <section>
          // so top-level sections are never trapped as children of an un-emitted intro frame.
          sectionStack.pop();
          if (parent.hasBodyContent) {
            emitSectionChapter(parent);
            tocRoot.push({
              id: `toc-${tocIdCounter++}`,
              title: parent.title || title,
              chapterIndex: parent.firstChapterIndex ?? 0,
              anchorId: parent.id || undefined,
              children: parent.tocChildren,
            });
          }
        } else if (parent && parent.hasBodyContent) {
          emitSectionChapter(parent);
        }
        const frame: SectionFrame = {
          id: getAttr(attrs, 'id') ?? '',
          title: '',
          firstChapterIndex: null,
          tocChildren: [],
          htmlParts: [],
          charCount: 0,
          blockCount: 0,
          hasBodyContent: false,
          inTitle: false,
          hasCapturedTitle: false,
          isImplicitBodyIntro: false,
          titleParts: [],
        };
        sectionStack.push(frame);
        updateActiveTarget();
        return;
      }

      if (bodyMode === 'main') {
        const top = sectionStack[sectionStack.length - 1];
        if (!top) {
          // Content directly inside <body> before any <section>: create implicit section.
          sectionStack.push({
            id: chapterIndexCounter === 0 ? 'intro' : `intro-${chapterIndexCounter}`,
            title: '',
            firstChapterIndex: null,
            tocChildren: [],
            htmlParts: [],
            charCount: 0,
            blockCount: 0,
            hasBodyContent: false,
            inTitle: false,
            hasCapturedTitle: false,
            isImplicitBodyIntro: true,
            titleParts: [],
          });
        }
        const activeFrame = sectionStack[sectionStack.length - 1]!;
        if (
          name === 'title' &&
          blockDepth === 0 &&
          !activeFrame.inTitle &&
          !activeFrame.hasCapturedTitle
        ) {
          activeFrame.inTitle = true;
          activeFrame.titleParts = [];
          updateActiveTarget();
          return;
        }

        if (activeFrame.inTitle) {
          if (name === 'p') {
            if (activeFrame.titleParts.length > 0) activeFrame.titleParts.push(' ');
          }
          return;
        }
      }

      if (activeTarget !== 'body' && activeTarget !== 'note' && activeTarget !== 'annotation') {
        return;
      }

      const activeFrame =
        activeTarget === 'body' ? sectionStack[sectionStack.length - 1] : undefined;
      const markBodyContent = () => {
        if (activeFrame) {
          activeFrame.hasBodyContent = true;
        }
      };
      const blockAttr = () => {
        if (activeFrame && blockDepth === 0) {
          activeFrame.hasBodyContent = true;
          const idx = activeFrame.blockCount++;
          return ` data-block="${idx}"`;
        }
        return '';
      };

      switch (name) {
        case 'p':
        case 'v': {
          const cls = name === 'v' ? ' class="fb2-verse"' : '';
          appendHtml(`<p${cls}${blockAttr()}>`);
          blockDepth += 1;
          break;
        }
        case 'subtitle':
          appendHtml(`<h3 class="fb2-subtitle"${blockAttr()}>`);
          blockDepth += 1;
          break;
        case 'title':
          appendHtml(`<div class="fb2-poem-title"${blockAttr()}>`);
          blockDepth += 1;
          break;
        case 'epigraph':
          appendHtml(`<blockquote class="fb2-epigraph"${blockAttr()}>`);
          blockDepth += 1;
          break;
        case 'cite':
          appendHtml(`<blockquote class="fb2-cite"${blockAttr()}>`);
          blockDepth += 1;
          break;
        case 'poem':
          appendHtml(`<div class="fb2-poem"${blockAttr()}>`);
          blockDepth += 1;
          break;
        case 'stanza':
          appendHtml('<div class="fb2-stanza">');
          blockDepth += 1;
          break;
        case 'text-author':
          appendHtml(`<p class="fb2-text-author"${blockAttr()}>`);
          blockDepth += 1;
          break;
        case 'empty-line':
          appendHtml(`<div class="fb2-empty-line"${blockAttr()} aria-hidden="true"></div>`);
          break;
        case 'emphasis':
          markBodyContent();
          appendHtml('<em>');
          break;
        case 'strong':
          appendHtml('<strong>');
          break;
        case 'sup':
          appendHtml('<sup>');
          break;
        case 'sub':
          appendHtml('<sub>');
          break;
        case 'code':
          appendHtml('<code>');
          break;
        case 'strikethrough':
          appendHtml('<s>');
          break;
        case 'table':
          appendHtml(`<table${blockAttr()}>`);
          blockDepth += 1;
          break;
        case 'tr':
          appendHtml('<tr>');
          break;
        case 'td':
          appendHtml('<td>');
          break;
        case 'th':
          appendHtml('<th>');
          break;
        case 'a': {
          const href = getAttr(attrs, 'l:href', 'xlink:href', 'href') ?? '';
          const linkType = (getAttr(attrs, 'type') ?? '').toLowerCase();
          if (linkType === 'note' || href.startsWith('#')) {
            const noteId = stripHashPrefix(href);
            appendHtml(
              `<a href="#fn-${escapeAttr(noteId)}" data-footnote="${escapeAttr(noteId)}" class="folio-footnote-ref">`
            );
          } else if (/^https?:\/\//i.test(href)) {
            appendHtml(`<a href="${escapeAttr(href)}" target="_blank" rel="noopener noreferrer">`);
          } else {
            appendHtml('<span>');
          }
          break;
        }
        case 'image': {
          const assetId = stripHashPrefix(getAttr(attrs, 'l:href', 'xlink:href', 'href'));
          const alt = getAttr(attrs, 'alt') ?? '';
          if (assetId) {
            if (activeFrame) readableBody = true;
            appendHtml(
              `<img data-asset="${escapeAttr(assetId)}" alt="${escapeAttr(alt)}" class="folio-book-image"${blockAttr()} />`
            );
          }
          break;
        }
        default:
          break;
      }
    };

    const handleText = (text: string) => {
      if (inBinary) {
        const { bytes, nextCarry } = decodeBase64Chunk(text, binaryCarry, false);
        binaryCarry = nextCarry;
        if (bytes && bytes.byteLength > 0) {
          const copy = new Uint8Array(bytes.byteLength);
          copy.set(bytes);
          binaryChunks.push(copy.buffer);
          binaryByteLen += bytes.byteLength;
        }
        return;
      }

      if (inTitleInfo) {
        if (inBookTitle) {
          title += text;
          return;
        }
        if (currentAuthor && authorField) {
          currentAuthor[authorField] += text;
          return;
        }
        if (inLang) {
          language = (language ?? '') + text;
          return;
        }
        if (inDate && !year) {
          year = text;
          return;
        }
        if (inGenre && genres.length > 0) {
          genres[genres.length - 1] = (genres[genres.length - 1] ?? '') + text;
          return;
        }
      }

      if (
        !readableBody &&
        (activeTarget === 'body' || activeTarget === 'title') &&
        /\S/.test(text)
      ) {
        readableBody = true;
      }
      if (activeTarget === 'title') {
        const top = sectionStack[sectionStack.length - 1];
        if (top) top.titleParts.push(text);
        return;
      }

      if (activeTarget === 'noteTitle') {
        currentNoteTitleParts.push(text);
        return;
      }

      if (activeTarget === 'body' || activeTarget === 'note' || activeTarget === 'annotation') {
        if (activeTarget === 'body') {
          if (blockDepth === 0 && !/\S/.test(text)) {
            return;
          }
          const top = sectionStack[sectionStack.length - 1];
          if (top) {
            top.charCount += text.length;
            if (/\S/.test(text)) top.hasBodyContent = true;
          }
        }
        appendHtml(escapeHtml(text));
      }
    };

    const handleCloseTag = (rawTagName: string) => {
      const name = rawTagName.toLowerCase();
      tagStack.pop();

      if (name === 'binary' && inBinary) {
        const { bytes } = decodeBase64Chunk('', binaryCarry, true);
        if (bytes && bytes.byteLength > 0) {
          const copy = new Uint8Array(bytes.byteLength);
          copy.set(bytes);
          binaryChunks.push(copy.buffer);
          binaryByteLen += bytes.byteLength;
        }
        if (binaryId) {
          const blobAsset = new Blob(binaryChunks, { type: binaryContentType });
          assetsBatch.push({
            pathHash,
            assetId: binaryId,
            mimeType: binaryContentType,
            blob: blobAsset,
          });
          pendingAssetsBytes += binaryByteLen;
          if (assetsBatch.length >= 10 || pendingAssetsBytes >= 4 * 1024 * 1024) {
            flushAssets();
          }
        }
        inBinary = false;
        binaryId = '';
        binaryCarry = '';
        binaryChunks = [];
        binaryByteLen = 0;
        return;
      }

      if (inTitleInfo) {
        if (name === 'title-info') {
          inTitleInfo = false;
          return;
        }
        if (name === 'book-title') {
          inBookTitle = false;
          title = title.trim() || fileName.replace(/\.fb2$/i, '');
          return;
        }
        if (name === 'author' && currentAuthor) {
          flushCurrentAuthor();
          currentAuthor = null;
          authorField = null;
          return;
        }
        if (
          currentAuthor &&
          (name === 'first-name' ||
            name === 'middle-name' ||
            name === 'last-name' ||
            name === 'nickname')
        ) {
          authorField = null;
          return;
        }
        if (name === 'lang') {
          inLang = false;
          const trimmedLang = language?.trim();
          language = trimmedLang ? normalizeBookLanguage(trimmedLang) : undefined;
          return;
        }
        if (name === 'date') {
          inDate = false;
          year = year?.trim();
          return;
        }
        if (name === 'genre') {
          inGenre = false;
          if (genres.length > 0) {
            genres[genres.length - 1] = (genres[genres.length - 1] ?? '').trim();
          }
          return;
        }
        if (name === 'annotation') {
          inAnnotation = false;
          updateActiveTarget();
          return;
        }
        if (name === 'coverpage') {
          inCoverpage = false;
          return;
        }
      }

      if (name === 'body') {
        bodyDepth = Math.max(0, bodyDepth - 1);
        if (bodyMode === 'main' && sectionStack.length > 0) {
          // Flush any remaining implicit body-level intro or unclosed sections into chapters & TOC.
          while (sectionStack.length > 0) {
            const frame = sectionStack.pop()!;
            if (frame.isImplicitBodyIntro) {
              if (frame.hasBodyContent || (chapterIndexCounter === 0 && frame.title)) {
                emitSectionChapter(frame);
                tocRoot.push({
                  id: `toc-${tocIdCounter++}`,
                  title: frame.title || title,
                  chapterIndex: frame.firstChapterIndex ?? 0,
                  anchorId: frame.id || undefined,
                  children: frame.tocChildren,
                });
              }
            } else {
              if (frame.hasBodyContent || frame.tocChildren.length === 0) {
                emitSectionChapter(frame);
              }
              const tocItem: TocItem = {
                id: `toc-${tocIdCounter++}`,
                title: frame.title || `Section ${(frame.firstChapterIndex ?? 0) + 1}`,
                chapterIndex: frame.firstChapterIndex ?? Math.max(0, chapterIndexCounter - 1),
                anchorId: frame.id || undefined,
                children: frame.tocChildren,
              };
              const parent = sectionStack[sectionStack.length - 1];
              if (parent && !parent.isImplicitBodyIntro) {
                if (parent.firstChapterIndex === null) {
                  parent.firstChapterIndex = tocItem.chapterIndex;
                }
                parent.tocChildren.push(tocItem);
              } else {
                tocRoot.push(tocItem);
              }
            }
          }
        }
        if (bodyDepth === 0) {
          bodyMode = 'none';
        }
        updateActiveTarget();
        return;
      }

      if (bodyMode === 'notes') {
        if (name === 'title' && currentNoteInTitle) {
          currentNoteInTitle = false;
          updateActiveTarget();
          return;
        }
        if (name === 'section') {
          if (noteSectionDepth === 1 && currentNoteId) {
            footnotesBatch.push({
              pathHash,
              noteId: currentNoteId,
              title: currentNoteTitleParts.join('').trim() || undefined,
              html: currentNoteHtmlParts.join(''),
            });
            if (footnotesBatch.length >= 25) {
              flushFootnotes();
            }
            currentNoteId = null;
            currentNoteTitleParts = [];
            currentNoteHtmlParts = [];
          }
          noteSectionDepth = Math.max(0, noteSectionDepth - 1);
          updateActiveTarget();
          return;
        }
      }

      if (bodyMode === 'main') {
        const top = sectionStack[sectionStack.length - 1];
        if (name === 'title' && top?.inTitle) {
          top.inTitle = false;
          top.hasCapturedTitle = true;
          top.title = top.titleParts.join('').replace(/\s+/g, ' ').trim();
          if (top.title) {
            const idx = top.blockCount++;
            top.htmlParts.unshift(
              `<h2 class="fb2-chapter-title" data-block="${idx}">${escapeHtml(top.title)}</h2>`
            );
            top.charCount += top.title.length;
          }
          updateActiveTarget();
          return;
        }
        if (top?.inTitle) {
          return;
        }
        if (name === 'section' && top) {
          sectionStack.pop();
          if (top.hasBodyContent || top.tocChildren.length === 0) {
            emitSectionChapter(top);
          }
          const tocItem: TocItem = {
            id: `toc-${tocIdCounter++}`,
            title: top.title || `Section ${(top.firstChapterIndex ?? 0) + 1}`,
            chapterIndex: top.firstChapterIndex ?? Math.max(0, chapterIndexCounter - 1),
            anchorId: top.id || undefined,
            children: top.tocChildren,
          };
          const parent = sectionStack[sectionStack.length - 1];
          if (parent) {
            if (parent.firstChapterIndex === null) {
              parent.firstChapterIndex = tocItem.chapterIndex;
            }
            parent.tocChildren.push(tocItem);
          } else {
            tocRoot.push(tocItem);
          }
          updateActiveTarget();
          return;
        }
      }

      if (activeTarget !== 'body' && activeTarget !== 'note' && activeTarget !== 'annotation') {
        return;
      }

      switch (name) {
        case 'p':
        case 'v':
        case 'text-author':
          appendHtml('</p>');
          blockDepth = Math.max(0, blockDepth - 1);
          break;
        case 'subtitle':
          appendHtml('</h3>');
          blockDepth = Math.max(0, blockDepth - 1);
          break;
        case 'epigraph':
        case 'cite':
          appendHtml('</blockquote>');
          blockDepth = Math.max(0, blockDepth - 1);
          break;
        case 'poem':
        case 'stanza':
        case 'title':
          appendHtml('</div>');
          blockDepth = Math.max(0, blockDepth - 1);
          break;
        case 'emphasis':
          appendHtml('</em>');
          break;
        case 'strong':
          appendHtml('</strong>');
          break;
        case 'sup':
          appendHtml('</sup>');
          break;
        case 'sub':
          appendHtml('</sub>');
          break;
        case 'code':
          appendHtml('</code>');
          break;
        case 'strikethrough':
          appendHtml('</s>');
          break;
        case 'table':
          appendHtml('</table>');
          blockDepth = Math.max(0, blockDepth - 1);
          break;
        case 'tr':
          appendHtml('</tr>');
          break;
        case 'td':
          appendHtml('</td>');
          break;
        case 'th':
          appendHtml('</th>');
          break;
        case 'a':
          appendHtml('</a>');
          break;
        default:
          break;
      }
    };

    const xmlStream = new TolerantXmlStreamParser(
      {
        onOpenTag: handleOpenTag,
        onText: handleText,
        onCloseTag: handleCloseTag,
      },
      { voidTags: FB2_VOID_TAGS }
    );

    // Stream Blob through ReadableStream -> TextDecoder -> TolerantXmlStreamParser
    const stream = blob.stream();
    const reader = stream.getReader();
    let bytesRead = 0;
    const progressTotalBytes = blob.size || fileSize;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          bytesRead += value.byteLength;
          const textChunk = decoder.decode(value, { stream: true });
          if (textChunk) {
            xmlStream.write(textChunk);
          }
          if (progressTotalBytes > 0) {
            ctx.onProgress?.({
              stage: 'parsing',
              percent: Math.min(95, Math.round((bytesRead / progressTotalBytes) * 95)),
            });
          }
        }
      }
      const tail = decoder.decode();
      if (tail) {
        xmlStream.write(tail);
      }
      xmlStream.close();
    } finally {
      reader.releaseLock();
    }

    if (rootName !== 'fictionbook' || !seenMainBody || !readableBody || chapterIndexCounter === 0) {
      await Promise.all(pendingWrites);
      throw new Error('Expected a FictionBook document with readable body content');
    }

    flushChapters();
    flushFootnotes();
    flushAssets();
    await Promise.all(pendingWrites);

    const now = Date.now();
    const metadata: BookMetadata = {
      pathHash,
      relativePath,
      fileName,
      format: 'fb2',
      title,
      authors,
      language: language || undefined,
      year: year || undefined,
      series: series || undefined,
      seriesNumber: seriesNumber || undefined,
      genres: genres.filter(Boolean),
      annotation: annotationParts.join('').trim() || undefined,
      coverAssetId,
      chapterCount: chapterIndexCounter,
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
      chapterWeights,
      chapterIds,
      toc: tocRoot,
    };

    await putBookMetadata(metadata);
    ctx.onProgress?.({ stage: 'saving', percent: 100 });
    return metadata;
  }
}
