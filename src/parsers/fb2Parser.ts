import { feedXml } from './fb2/stream';
import { PendingWrites } from './fb2/pendingWrites';
import { Fb2Binary } from './fb2/binary';
import { Fb2Notes } from './fb2/notes';
import { putAssetsBatch, putBookMetadata, putChaptersBatch, putFootnotesBatch } from '@/storage/db';
import type {
  AssetRecord,
  BookMetadata,
  ChapterRecord,
  FootnoteRecord,
  TocItem,
} from '@/types/book';
import { getAttr, stripHashPrefix } from './fb2/attributes';
import { Fb2Description } from './fb2/description';
import { escapeAttr, escapeHtml } from '@/utils/xmlSanitize';
import { createXmlDecoder, XML_PROLOG_BYTES } from './xml/encoding';
import { parserVersion } from './core/parserVersion';
import type { BookFormatParser, ParseContext } from './core/contracts';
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
    const headBuffer = new Uint8Array(await blob.slice(0, XML_PROLOG_BYTES).arrayBuffer());
    const decoder = createXmlDecoder(headBuffer);

    const description = new Fb2Description(fileName);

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
    const pendingWrites = new PendingWrites();

    const flushChapters = () => {
      if (chaptersBatch.length === 0) return;
      const batch = chaptersBatch;
      chaptersBatch = [];
      pendingWrites.add(putChaptersBatch(batch));
    };

    const flushFootnotes = () => {
      if (footnotesBatch.length === 0) return;
      const batch = footnotesBatch;
      footnotesBatch = [];
      pendingWrites.add(putFootnotesBatch(batch));
    };

    const flushAssets = () => {
      if (assetsBatch.length === 0) return;
      const batch = assetsBatch;
      assetsBatch = [];
      pendingAssetsBytes = 0;
      pendingWrites.add(putAssetsBatch(batch));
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
        title: frame.title || description.metadata.title,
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

    let bodyDepth = 0;
    let bodyMode: 'none' | 'main' | 'notes' = 'none';
    let seenMainBody = false;
    let rootName: string | undefined;
    let readableBody = false;
    let frontMatterEmitted = false;

    const emitFrontMatterIfApplicable = () => {
      const { title, authors, coverAssetId, series, seriesNumber } = description.metadata;
      if (frontMatterEmitted) return;
      frontMatterEmitted = true;
      const annotationHtml = description.annotationParts.join('').trim();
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

    const notes = new Fb2Notes(pathHash, (record) => {
      footnotesBatch.push(record);
      if (footnotesBatch.length >= 25) flushFootnotes();
    });
    let binary: Fb2Binary | undefined;

    let activeTarget: 'none' | 'annotation' | 'title' | 'body' | 'note' | 'noteTitle' = 'none';
    let activeHtmlTarget: string[] | null = null;
    let blockDepth = 0;

    const appendHtml = (html: string) => {
      if (activeHtmlTarget) {
        activeHtmlTarget.push(html);
      }
    };

    const updateActiveTarget = () => {
      if (description.inAnnotation) {
        activeTarget = 'annotation';
        activeHtmlTarget = description.annotationParts;
        return;
      }
      const noteTarget = bodyMode === 'notes' ? notes.target : undefined;
      if (noteTarget) {
        activeTarget = noteTarget.kind;
        activeHtmlTarget = noteTarget.parts;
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

      if (name === 'binary') {
        binary = new Fb2Binary(attrs);
        return;
      }

      if (description.open(name, attrs)) {
        if (name === 'annotation') updateActiveTarget();
        return;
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

      if (bodyMode === 'notes' && notes.open(name, attrs)) {
        updateActiveTarget();
        return;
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
              title: parent.title || description.metadata.title,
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
      if (binary) {
        binary.write(text);
        return;
      }

      if (description.text(text)) return;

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
        appendHtml(text);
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

      if (name === 'binary' && binary) {
        const asset = binary.finish(pathHash);
        binary = undefined;
        if (asset) {
          assetsBatch.push(asset);
          pendingAssetsBytes += asset.blob.size;
          if (assetsBatch.length >= 10 || pendingAssetsBytes >= 4 * 1024 * 1024) {
            flushAssets();
          }
        }
        return;
      }

      if (description.close(name)) {
        if (name === 'annotation') updateActiveTarget();
        return;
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
                  title: frame.title || description.metadata.title,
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

      if (bodyMode === 'notes' && notes.close(name)) {
        updateActiveTarget();
        return;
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

    await feedXml(ctx, decoder, xmlStream, pendingWrites);

    if (rootName !== 'fictionbook' || !seenMainBody || !readableBody || chapterIndexCounter === 0) {
      throw new Error('Expected a FictionBook document with readable body content');
    }

    flushChapters();
    flushFootnotes();
    flushAssets();
    await pendingWrites.drain();

    const { title, authors, language, year, series, seriesNumber, genres, coverAssetId } =
      description.metadata;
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
      annotation: description.annotationParts.join('').trim() || undefined,
      coverAssetId,
      chapterCount: chapterIndexCounter,
      totalChars,
      fileSize,
      parserVersion: parserVersion('fb2'),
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
