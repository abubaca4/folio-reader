import 'fake-indexeddb/auto';
import { persistedOutput } from '../tests/output';
import { BlobWriter, TextReader, Uint8ArrayReader, ZipReader, ZipWriter } from '@zip.js/zip.js';
import { describe, expect, it, vi } from 'vitest';
import {
  getAsset,
  getBookChapters,
  getBookMetadata,
  getBookState,
  IndexedDBFallbackFileStore,
  putBookMetadata,
  putBookState,
  putChaptersBatch,
} from '@/storage/db';
import { ingestFromOpfs } from '../import/ingest';
import { renderMetafile } from '../metafile/renderMetafile';
import { DocxParser, readDocxMetadata } from './docxParser';

vi.mock('@/storage/db', { spy: true });
vi.mock('../metafile/renderMetafile', { spy: true });

const WORD_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE_REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const DRAW_NS = 'http://schemas.openxmlformats.org/drawingml/2006/main';

async function docx(body: string, extra: Record<string, string | Uint8Array> = {}) {
  const writer = new ZipWriter(new BlobWriter(), { useWebWorkers: false });
  const document = `<w:document xmlns:w="${WORD_NS}" xmlns:r="${REL_NS}" xmlns:a="${DRAW_NS}"><w:body>${body}</w:body></w:document>`;
  for (const [name, value] of Object.entries({ 'word/document.xml': document, ...extra })) {
    await writer.add(
      name,
      typeof value === 'string' ? new TextReader(value) : new Uint8ArrayReader(value)
    );
  }
  return writer.close();
}

function readHtml(html: string): HTMLElement {
  const element = document.createElement('div');
  element.innerHTML = html;
  return element;
}

function run(text: string): string {
  return `<w:r><w:t>${text}</w:t></w:r>`;
}

function paragraph(text: string, style = ''): string {
  return `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ''}${text}</w:p>`;
}

function importDocx(blob: Blob, fileName: string) {
  return new DocxParser().ingest({
    blob,
    pathHash: fileName,
    relativePath: fileName,
    fileName,
    fileSize: blob.size,
  });
}

describe('DOCX ingestion', () => {
  it('preserves linked DrawingML and VML images as inert fallbacks with embedded priority', async () => {
    const drawing = (link: string, name: string, embed = '') =>
      `<w:r><w:drawing xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">
        <wp:docPr descr="${name}"/><a:blip r:link="${link}" ${embed}/>
      </w:drawing></w:r>`;
    const vml =
      '<w:r><w:pict xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office">' +
      '<v:shape alt="VML fallback"><v:imagedata o:relid="vml"/></v:shape></w:pict></w:r>';
    const source = await docx(
      paragraph(
        drawing('safe', 'An &lt;image&gt;') +
          drawing('safe', 'Embedded', 'r:embed="local"') +
          drawing('unsafe', 'Unavailable') +
          vml
      ),
      {
        'word/_rels/document.xml.rels': `<Relationships xmlns="${PACKAGE_REL_NS}">
          <Relationship Id="safe" Type="${REL_NS}/image" TargetMode="External" Target="https://example.test/fig?a=1&amp;b=2"/>
          <Relationship Id="unsafe" Type="${REL_NS}/image" TargetMode="External" Target="http://example.test/private"/>
          <Relationship Id="vml" Type="${REL_NS}/image" TargetMode="External" Target="https://example.test/vml"/>
          <Relationship Id="local" Type="${REL_NS}/image" Target="media/local.png"/>
          </Relationships>`,
        'word/media/local.png': Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10),
      }
    );
    const book = await importDocx(source, 'external-images.docx');
    const [chapter] = await getBookChapters(book.pathHash);
    const rendered = readHtml(chapter!.html);
    expect(
      [...rendered.querySelectorAll('span[data-external-image]')].map((image) => [
        image.getAttribute('data-external-image'),
        image.textContent,
      ])
    ).toEqual([
      ['https://example.test/fig?a=1&b=2', 'An <image>'],
      ['https://example.test/vml', 'VML fallback'],
    ]);
    expect(rendered.querySelector('[src]')).toBeNull();
    expect(rendered.querySelector('img')?.dataset.asset).toBe('word/media/local.png');
    expect(rendered.textContent).toContain('Unavailable');
    expect(await getAsset(book.pathHash, 'https://example.test/vml')).toBeUndefined();
  });

  it('stages referenced metafiles once and removes failed picture markup on upgrade', async () => {
    const render = vi.mocked(renderMetafile).mockResolvedValue(undefined);
    const drawing = (id: string) => `<w:r><w:drawing><a:blip r:embed="${id}"/></w:drawing></w:r>`;
    const relationships = [
      ['wmf', 'media/valid.WMF'],
      ['emf', 'media/failed.emf'],
      ['unused', 'media/unused.emf'],
    ]
      .map(([id, path]) => `<Relationship Id="${id}" Type="${REL_NS}/image" Target="${path}"/>`)
      .join('');
    try {
      const source = await docx(
        paragraph(run('Before') + drawing('wmf') + drawing('emf') + drawing('wmf') + run('After')),
        {
          'word/_rels/document.xml.rels': `<Relationships xmlns="${PACKAGE_REL_NS}">${relationships}</Relationships>`,
          'word/media/valid.WMF': Uint8Array.of(1, 2, 3),
          'word/media/failed.emf': Uint8Array.of(4, 5, 6),
          'word/media/unused.emf': Uint8Array.of(7, 8, 9),
        }
      );
      const store = new IndexedDBFallbackFileStore();
      const fileName = 'metafile-upgrade.docx';
      const request = { fileName, opfsKey: fileName, relativePath: fileName };
      await store.writeFromStream(request.opfsKey, source.stream());
      const previous = await ingestFromOpfs(request, store);
      if (previous.kind !== 'book') throw new Error('Expected book');
      const cached = { ...previous.metadata, parserVersion: 7 };
      await putBookMetadata(cached);
      expect((await getBookChapters(cached.pathHash))[0]?.html).not.toContain('data-asset');

      render.mockClear().mockImplementation(async (_job, source) => {
        expect(source).not.toBeInstanceOf(Blob);
        const image = source instanceof Blob ? source : await source.read();
        if (image?.type === 'image/wmf') {
          expect(new Uint8Array(await image.arrayBuffer())).toEqual(Uint8Array.of(1, 2, 3));
          return new Blob(['<svg/>'], { type: 'image/svg+xml' });
        }
      });
      const upgraded = await ingestFromOpfs({ ...request, expectedEdition: cached }, store);
      expect(upgraded).toMatchObject({ kind: 'book', metadata: { parserVersion: 9 } });
      const [chapter] = await getBookChapters(cached.pathHash);
      const rendered = readHtml(chapter!.html);
      expect(rendered.textContent).toBe('BeforeAfter');
      expect([...rendered.querySelectorAll('img')].map((image) => image.dataset.asset)).toEqual([
        'word/media/valid.WMF',
        'word/media/valid.WMF',
      ]);
      expect(render.mock.calls.map(([, source]) => source.type)).toEqual([
        'image/wmf',
        'image/emf',
      ]);
      expect(await getAsset(cached.pathHash, 'word/media/valid.WMF')).toMatchObject({
        mimeType: 'image/svg+xml',
      });
      expect(await getAsset(cached.pathHash, 'word/media/failed.emf')).toBeUndefined();
    } finally {
      render.mockRestore();
    }
  });

  it('saves the first complete, bounded section geometry in twips', async () => {
    const section = (size: string, margins: string) =>
      `<w:sectPr><w:pgSz ${size}/><w:pgMar ${margins}/></w:sectPr>`;
    const end = (properties: string) => `<w:p><w:pPr>${properties}</w:pPr></w:p>`;
    const margins = 'w:top="1134" w:right="567" w:bottom="1134" w:left="1701"';
    const body =
      end(section('w:w="99999" w:h="16838"', margins)) +
      end(section('w:w="2500" w:h="16838"', margins)) +
      end(section('w:w="11906" w:h="16838"', margins.replace('1134', '-1'))) +
      end(section('w:w="11906" w:h="16838"', margins)) +
      paragraph(run('Content')) +
      section('w:w="12240" w:h="15840"', margins);
    const book = await importDocx(await docx(body), 'word-paper.docx');
    expect(book.docxPage).toEqual({
      width: 11906,
      height: 16838,
      top: 1134,
      right: 567,
      bottom: 1134,
      left: 1701,
    });
    expect((await getBookMetadata(book.pathHash))?.docxPage).toEqual(book.docxPage);
  });

  it('cascades defaults and safe sheet properties without repeating inherited styles on runs', async () => {
    const styles = `<w:styles xmlns:w="${WORD_NS}">
      <w:docDefaults>
        <w:pPrDefault><w:pPr><w:spacing w:before="120"/></w:pPr></w:pPrDefault>
        <w:rPrDefault><w:rPr><w:rFonts w:ascii="Times New Roman"/></w:rPr></w:rPrDefault>
      </w:docDefaults>
      <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
        <w:pPr><w:spacing w:after="160" w:line="254" w:lineRule="auto"/></w:pPr>
        <w:rPr><w:sz w:val="28"/></w:rPr>
      </w:style>
      <w:style w:type="paragraph" w:styleId="Cover"><w:basedOn w:val="Normal"/>
        <w:pPr><w:ind w:left="5103" w:right="180" w:firstLine="240"/></w:pPr>
        <w:rPr><w:caps/></w:rPr>
      </w:style>
      <w:style w:type="character" w:styleId="Large"><w:rPr><w:sz w:val="36"/></w:rPr></w:style>
    </w:styles>`;
    const blank = '<w:p><w:pPr><w:rPr><w:sz w:val="40"/></w:rPr></w:pPr></w:p>';
    const cover = `<w:p><w:pPr><w:pStyle w:val="Cover"/>
      <w:spacing w:after="0" w:line="360" w:lineRule="exact"/>
      <w:ind w:hanging="120"/><w:pBdr><w:bottom w:val="single" w:sz="12"/></w:pBdr>
      </w:pPr>
      <w:r><w:rPr><w:rFonts w:ascii="Times New Roman"/><w:sz w:val="28"/></w:rPr><w:t>Cover</w:t></w:r>
      <w:r><w:rPr><w:rStyle w:val="Large"/><w:caps w:val="0"/>
      <w:rFonts w:ascii="evil&quot;;color:red"/><w:sz w:val="20000"/></w:rPr><w:t> Title</w:t></w:r>
    </w:p>`;
    const body = paragraph(run('Intro')) + blank + cover + paragraph(run('  '));
    const book = await importDocx(
      await docx(body, { 'word/styles.xml': styles }),
      'word-sheet-format.docx'
    );
    const [chapter] = await getBookChapters(book.pathHash);
    const [intro, title, spaces] = Array.from(readHtml(chapter!.html).querySelectorAll('p'));
    expect(chapter!.blockCount).toBe(3);
    expect([intro?.textContent, title?.textContent, spaces?.textContent]).toEqual([
      'Intro',
      'Cover Title',
      '  ',
    ]);
    expect(intro?.getAttribute('style')).toBe(
      "--docx-font:'Times New Roman','Liberation Serif',serif;--docx-size:14pt;--docx-line:1.2171;--docx-before:6pt;--docx-after:8pt"
    );
    expect(title?.getAttribute('data-block')).toBe('1');
    expect(title?.hasAttribute('data-docx-short')).toBe(true);
    expect(title?.getAttribute('style')?.split(';')).toEqual(
      expect.arrayContaining([
        '--docx-case:uppercase',
        '--docx-left:255.15pt',
        '--docx-right:9pt',
        '--docx-indent:-6pt',
        '--docx-line:18pt',
        '--docx-after:0pt',
        '--docx-rule:1.5pt',
        '--docx-gap:38.342pt',
      ])
    );
    const overrides = title?.querySelectorAll('[data-docx-run]');
    expect(overrides).toHaveLength(1);
    expect(overrides?.[0]?.getAttribute('style')).toBe('--docx-run-size:18pt;--docx-run-case:none');
    expect(spaces?.hasAttribute('data-docx-blank')).toBe(true);
    expect(spaces?.getAttribute('style')).not.toContain('--docx-gap');
    expect(chapter!.html).not.toContain('evil');
  });

  it('preserves book block numbers while carrying standalone and trailing sheet breaks forward', async () => {
    const pageBreak = '<w:r><w:br w:type="page"/></w:r>';
    const body =
      paragraph(pageBreak) +
      paragraph(run('Prior text')) +
      paragraph(pageBreak) +
      paragraph(run('Analysis'), 'Heading1') +
      paragraph(run('Requirements'), 'Heading2') +
      paragraph(run('End of sheet') + pageBreak) +
      paragraph(run('Next sheet') + pageBreak) +
      paragraph(pageBreak);
    const book = await importDocx(await docx(body), 'word-page-breaks.docx');
    const chapters = await getBookChapters(book.pathHash);
    const blocks = chapters.map(({ html }) => [...readHtml(html).children]);

    expect(book.docxSheetStarts).toEqual([0, 1]);
    expect(book.toc).toMatchObject([
      {
        title: 'Analysis',
        chapterIndex: 1,
        children: [{ title: 'Requirements', chapterIndex: 2 }],
      },
    ]);
    expect(blocks.map((group) => group.map((block) => block.textContent))).toEqual([
      ['', 'Prior text', ''],
      ['Analysis'],
      ['Requirements', 'End of sheet', 'Next sheet', ''],
    ]);
    expect(
      blocks.map((group) => group.map((block) => block.hasAttribute('data-docx-sheet-before')))
    ).toEqual([[false, true, false], [true], [false, false, true, false]]);
    expect(
      blocks.map((group) =>
        group
          .filter((block) => block.hasAttribute('data-docx-sheet-empty'))
          .map((block) => block.getAttribute('data-block'))
      )
    ).toEqual([['0', '2'], [], ['3']]);
    expect(chapters.map((chapter) => chapter.blockCount)).toEqual([3, 1, 4]);
    expect(chapters.every((chapter) => !chapter.html.includes('data-docx-sheet-inline'))).toBe(
      true
    );
  });

  it('preserves blank runs at document, table and page boundaries without adding book blocks', async () => {
    const blank = paragraph('');
    const pageBreak = paragraph('<w:r><w:br w:type="page"/></w:r>');
    const body =
      blank.repeat(20) +
      '<w:p><w:pPr><w:sectPr/></w:pPr></w:p>' +
      paragraph(run('Heading'), 'Heading1') +
      blank.repeat(2) +
      `<w:tbl><w:tr><w:tc>${blank}${paragraph(run('First'))}${blank}</w:tc>
        <w:tc>${paragraph(run('Second'))}</w:tc></w:tr></w:tbl>` +
      blank +
      pageBreak +
      blank +
      paragraph(run('After')) +
      blank.repeat(2);
    const book = await importDocx(await docx(body), 'word-blank-runs.docx');
    const chapters = await getBookChapters(book.pathHash);
    expect(chapters.map(({ title, blockCount }) => [title, blockCount])).toEqual([['Heading', 4]]);
    const root = readHtml(chapters[0]!.html);
    const blocks = [...root.querySelectorAll('[data-block]')];
    expect(blocks.map((block) => [block.getAttribute('data-block'), block.tagName])).toEqual([
      ['0', 'H1'],
      ['1', 'TABLE'],
      ['2', 'P'],
      ['3', 'P'],
    ]);
    expect(blocks[0]?.hasAttribute('data-docx-sheet-before')).toBe(true);
    expect(blocks[1]?.querySelector('td p')?.getAttribute('style')).toBe('--docx-gap:13.8pt');
    expect(blocks[3]?.hasAttribute('data-docx-sheet-before')).toBe(true);
    expect(blocks[3]?.getAttribute('style')).toBe('--docx-gap:13.8pt');
    const gaps = [...root.querySelectorAll<HTMLElement>('[data-docx-gap-block]')];
    expect(gaps.map((gap) => gap.style.getPropertyValue('--docx-gap'))).toEqual([
      '276pt',
      '27.6pt',
      '13.8pt',
      '13.8pt',
      '27.6pt',
    ]);
    expect(gaps.map((gap) => gap.parentElement?.tagName)).toEqual([
      'DIV',
      'DIV',
      'TD',
      'DIV',
      'DIV',
    ]);
    expect(
      gaps.every((gap) =>
        gap.getAttribute('style')?.startsWith('display:var(--docx-sheet-gap-display,none);')
      )
    ).toBe(true);
  });

  it('uses default alignment and numbering indents for sheet lists', async () => {
    const styles = `<w:styles xmlns:w="${WORD_NS}">
      <w:docDefaults><w:pPrDefault><w:pPr><w:jc w:val="right"/></w:pPr></w:pPrDefault></w:docDefaults>
      <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
        <w:pPr><w:jc w:val="center"/></w:pPr>
      </w:style>
      <w:style w:type="paragraph" w:styleId="List">
        <w:pPr><w:ind w:left="720"/></w:pPr><w:rPr><w:sz w:val="28"/></w:rPr>
      </w:style>
    </w:styles>`;
    const numbering = `<w:numbering xmlns:w="${WORD_NS}">
      <w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/>
        <w:pPr><w:ind w:left="360" w:hanging="360"/></w:pPr>
      </w:lvl></w:abstractNum>
      <w:num w:numId="1"><w:abstractNumId w:val="1"/></w:num>
    </w:numbering>`;
    const list = (direct: string) => `<w:p><w:pPr><w:pStyle w:val="List"/>
      <w:numPr><w:numId w:val="1"/></w:numPr>${direct}</w:pPr>${run('Item')}</w:p>`;
    const body = paragraph(run('Default')) + list('') + list('<w:ind w:left="480"/>');
    const book = await importDocx(
      await docx(body, { 'word/styles.xml': styles, 'word/numbering.xml': numbering }),
      'word-list-indent.docx'
    );
    const [chapter] = await getBookChapters(book.pathHash);
    const root = readHtml(chapter!.html);
    expect(root.querySelector('p')?.getAttribute('style')).toBe('--docx-align:center');
    const items = [...root.querySelectorAll<HTMLElement>('ol > li[data-docx-list-indent]')];
    expect(items.map((item) => item.style.getPropertyValue('--docx-left'))).toEqual([
      '18pt',
      '24pt',
    ]);
    expect(items.map((item) => item.style.getPropertyValue('--docx-size'))).toEqual([
      '14pt',
      '14pt',
    ]);
    expect(items.map((item) => item.style.getPropertyValue('--docx-align'))).toEqual([
      'right',
      'right',
    ]);
  });

  it('preserves a page break inside a block and distinguishes line breaks and pagination hints', async () => {
    const body = paragraph(
      run('One') +
        '<w:r><w:br w:type="page"/><w:br w:type="page"/></w:r>' +
        run('Two') +
        '<w:r><w:lastRenderedPageBreak/><w:br/><w:cr/></w:r>' +
        run('Three')
    );
    const book = await importDocx(await docx(body), 'word-inline-breaks.docx');
    const [chapter] = await getBookChapters(book.pathHash);
    const block = readHtml(chapter!.html).querySelector('p[data-block="0"]')!;
    expect(chapter!.blockCount).toBe(1);
    expect(block.textContent).toBe('OneTwoThree');
    expect(block.querySelectorAll('br:not([data-docx-sheet-line])')).toHaveLength(2);
    expect(block.querySelectorAll('[data-docx-sheet-inline]')).toHaveLength(1);
    expect(block.querySelector('[data-docx-sheet-inline]')?.nextSibling?.textContent).toBe('Two');
  });

  it('uses inherited paragraph breaks and page-changing sections, with local overrides', async () => {
    const properties = (xml: string, title: string) =>
      `<w:p><w:pPr>${xml}</w:pPr>${run(title)}</w:p>`;
    const styles = `<w:styles xmlns:w="${WORD_NS}">
      <w:style w:styleId="base"><w:pPr><w:pageBreakBefore/></w:pPr></w:style>
      <w:style w:styleId="child"><w:basedOn w:val="base"/></w:style>
      </w:styles>`;
    const body =
      paragraph(run('First')) +
      paragraph(run('Inherited'), 'child') +
      properties('<w:pStyle w:val="child"/><w:pageBreakBefore w:val="0"/>', 'Override') +
      properties('<w:sectPr><w:type w:val="nextPage"/></w:sectPr>', 'First section end') +
      properties('<w:sectPr><w:type w:val="continuous"/></w:sectPr>', 'Continuous section') +
      properties('<w:sectPr/>', 'Next section') +
      paragraph(run('Last')) +
      '<w:sectPr><w:type w:val="continuous"/></w:sectPr>';
    const book = await importDocx(
      await docx(body, { 'word/styles.xml': styles }),
      'word-sections.docx'
    );
    const [chapter] = await getBookChapters(book.pathHash);
    const blocks = readHtml(chapter!.html);
    expect(book.docxSheetStarts).toEqual([0]);
    expect(
      [...blocks.querySelectorAll('[data-docx-sheet-before]')].map((block) => block.textContent)
    ).toEqual(['Inherited', 'Next section']);
  });

  it('bounds DOCX sheet groups by chapter count and aggregate content', async () => {
    const headings = Array.from({ length: 34 }, (_, index) =>
      paragraph(run(`Heading ${index}`), 'Heading1')
    ).join('');
    const largeChapter = paragraph(run('Heading'), 'Heading1') + paragraph(run('a'.repeat(15_000)));
    const body = headings + largeChapter.repeat(5);
    const book = await importDocx(await docx(body), 'word-bounded-sheets.docx');
    expect(book.docxSheetStarts).toEqual([0, 32, 36, 38]);
    expect((await getBookMetadata(book.pathHash))?.docxSheetStarts).toEqual(book.docxSheetStarts);
  });

  it('resolves the Word contents hierarchy to bookmarks across chapters and removes printed page numbers from the TOC', async () => {
    const entry = (title: string, bookmark: string, level: number) =>
      paragraph(
        `<w:hyperlink w:anchor="${bookmark}">${run(title.slice(0, 3))}${run(title.slice(3))}</w:hyperlink>` +
          `<w:r><w:tab/></w:r>` +
          `<w:r><w:fldChar w:fldCharType="begin"/><w:instrText>PAGEREF ${bookmark}</w:instrText>` +
          `<w:fldChar w:fldCharType="separate"/><w:t>42</w:t><w:fldChar w:fldCharType="end"/></w:r>`,
        `entry-${level}`
      );
    const heading = (title: string, bookmark: string, style: string) =>
      paragraph(`<w:bookmarkStart w:name="${bookmark}"/>${run(title)}`, style);
    const body =
      paragraph(run('Contents')) +
      entry('Part one', '_TocOne', 1) +
      entry('Nested section', '_TocTwo', 2) +
      entry('Other part', '_TocThree', 1) +
      heading('Part I', '_TocOne', 'first') +
      paragraph(run('Start here.')) +
      heading('Nested section', '_TocTwo', 'child') +
      paragraph(run('Then read this.')) +
      heading('Other part', '_TocThree', 'first');
    const styles = `<w:styles xmlns:w="${WORD_NS}">
      <w:style w:styleId="first"><w:pPr><w:outlineLvl w:val="0"/></w:pPr></w:style>
      <w:style w:styleId="child"><w:basedOn w:val="second"/></w:style>
      <w:style w:styleId="second"><w:pPr><w:outlineLvl w:val="1"/></w:pPr></w:style>
      <w:style w:styleId="entry-1"><w:name w:val="toc 1"/></w:style>
      <w:style w:styleId="entry-2"><w:name w:val="toc 2"/></w:style></w:styles>`;
    const blob = await docx(body, { 'word/styles.xml': styles });
    const book = await importDocx(blob, 'word-toc.docx');
    expect(await persistedOutput(book)).toMatchInlineSnapshot(`
      {
        "blocks": [
          4,
          2,
          2,
          1,
        ],
        "chapterCount": 4,
        "chapterIds": [
          "docx-0",
          "docx-1",
          "docx-2",
          "docx-3",
        ],
        "chapterWeights": [
          49,
          17,
          29,
          10,
        ],
        "format": "docx",
        "navigation": [
          [
            "docx-bookmark-0",
            1,
          ],
          [
            "docx-bookmark-2",
            3,
          ],
        ],
        "totalChars": 105,
      }
    `);
    expect(book.toc).toMatchObject([
      {
        title: 'Part one',
        chapterIndex: 1,
        children: [{ title: 'Nested section', chapterIndex: 2, children: [] }],
      },
      { title: 'Other part', chapterIndex: 3, children: [] },
    ]);
    expect(await getBookMetadata(book.pathHash)).toEqual(book);
    const chapters = (await getBookChapters(book.pathHash)).map((chapter) =>
      readHtml(chapter.html)
    );
    for (const entry of [book.toc[0]!, book.toc[0]!.children[0]!, book.toc[1]!]) {
      const selector = `a[data-docx-chapter="${entry.chapterIndex}"][href="#${entry.anchorId}"]`;
      expect(chapters[0]?.querySelector(selector)?.textContent).toBe(entry.title);
      expect(
        chapters[entry.chapterIndex]?.querySelector(
          `h1 > #${entry.anchorId}, h2 > #${entry.anchorId}`
        )
      ).toBeTruthy();
    }
  });

  it('keeps escaped text, run formatting, tables and package images while blocking unsafe links', async () => {
    const body =
      paragraph(run('Formatting'), 'Heading1') +
      paragraph(
        '<w:r><w:rPr><w:b/><w:i/></w:rPr><w:t>&lt;script&gt; &amp; text</w:t></w:r>' +
          `<w:hyperlink r:id="bad">${run('unsafe')}</w:hyperlink>` +
          `<w:hyperlink r:id="safe">${run('safe')}</w:hyperlink>` +
          `<w:del>${run('deleted')}</w:del>` +
          '<w:r><w:drawing><a:blip r:embed="picture"/></w:drawing></w:r>'
      ) +
      `<w:tbl><w:tr><w:trPr><w:tblHeader/></w:trPr><w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr>` +
      `${paragraph(run('Header'))}</w:tc></w:tr><w:tr><w:tc>${paragraph(run('Cell 1'))}</w:tc>` +
      `<w:tc>${paragraph(run('Cell 2'))}</w:tc></w:tr></w:tbl>`;
    const core =
      '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" ' +
      'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/">' +
      '<dc:title>Example title</dc:title><dc:creator>Example author</dc:creator><dc:language>en</dc:language>' +
      '<dc:description>Example &lt;img onerror=&quot;alert(1)&quot;&gt;</dc:description>' +
      '<dcterms:created>2024-01-01T00:00:00Z</dcterms:created></cp:coreProperties>';
    const relationships = `<Relationships xmlns="${PACKAGE_REL_NS}">
      <Relationship Id="picture" Type="${REL_NS}/image" Target="media/image.png"/>
      <Relationship Id="bad" Type="${REL_NS}/hyperlink" Target="javascript:alert(1)" TargetMode="External"/>
      <Relationship Id="safe" Type="${REL_NS}/hyperlink" Target="https://example.org/" TargetMode="External"/>
    </Relationships>`;
    const image = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const blob = await docx(body, {
      'docProps/core.xml': core,
      'word/_rels/document.xml.rels': relationships,
      'word/media/image.png': image,
    });
    expect(await readDocxMetadata(blob)).toMatchObject({
      title: 'Example title',
      creator: 'Example author',
      language: 'en',
      year: '2024',
    });
    const book = await importDocx(blob, 'word-formatting.docx');
    expect(book).toMatchObject({
      title: 'Example title',
      authors: ['Example author'],
      language: 'en',
      year: '2024',
    });
    expect(readHtml(book.annotation!).textContent).toBe('Example <img onerror="alert(1)">');
    expect(readHtml(book.annotation!).querySelector('img')).toBeNull();
    expect(book.toc).toMatchObject([{ title: 'Formatting', chapterIndex: 0 }]);
    const rendered = readHtml((await getBookChapters(book.pathHash))[0]!.html);
    expect(rendered.querySelector('em strong')?.textContent).toBe('<script> & text');
    expect(rendered.querySelector('script')).toBeNull();
    expect(rendered.textContent).toContain('unsafe');
    expect(rendered.textContent).not.toContain('deleted');
    expect(Array.from(rendered.querySelectorAll('a')).map((link) => link.href)).toEqual([
      'https://example.org/',
    ]);
    expect(rendered.querySelector('table th[colspan="2"]')?.textContent).toBe('Header');
    expect(
      Array.from(rendered.querySelectorAll('table td')).map((cell) => cell.textContent)
    ).toEqual(['Cell 1', 'Cell 2']);
    const assetId = rendered.querySelector('img')!.getAttribute('data-asset')!;
    expect(await getAsset(book.pathHash, assetId)).toMatchObject({
      mimeType: 'image/png',
      blob: { size: image.length },
    });
  });

  it('resolves package relationships by namespace and exact part path', async () => {
    const rootRelationships = (target: string) => `<Relationships xmlns="${PACKAGE_REL_NS}">
      <Relationship Id="external" Type="${REL_NS}/officeDocument" Target="https://example.invalid/book" TargetMode="External"/>
      <Relationship xmlns="urn:ignored" Id="wrongNs" Type="${REL_NS}/officeDocument" Target="missing.xml"/>
      <Relationship Id="doc" Type="${REL_NS}/officeDocument" Target="${target}"/>
    </Relationships>`;
    const main = `<w:document xmlns:w="${WORD_NS}"><w:body>${paragraph(run('Custom document'))}</w:body></w:document>`;
    const custom = await docx(paragraph(run('Default document')), {
      '_rels/.rels': rootRelationships('/parts/Main.xml'),
      'parts/Main.xml': main,
    });
    const book = await importDocx(custom, 'word-custom.docx');
    expect((await getBookChapters(book.pathHash))[0]?.html).toContain('Custom document');

    const wrongCase = await docx('', {
      '_rels/.rels': rootRelationships('/parts/main.xml'),
      'parts/Main.xml': main,
    });
    await expect(importDocx(wrongCase, 'word-case.docx')).rejects.toThrow(
      'DOCX document part is missing'
    );
  });

  it('bounds chapters even when a document contains a long paragraph in a single table cell', async () => {
    const text = 'a'.repeat(16 * 1024 - 1) + '🌉' + 'b'.repeat(150_000);
    const blob = await docx(`<w:tbl><w:tr><w:tc>${paragraph(run(text))}</w:tc></w:tr></w:tbl>`);
    const book = await importDocx(blob, 'word-long.docx');
    const chapters = await getBookChapters(book.pathHash);
    expect(chapters.length).toBeGreaterThan(3);
    expect(book.totalChars).toBe(text.length);
    expect(book.toc).toEqual([]);
    expect(chapters.every((chapter) => chapter.charCount <= 40 * 1024)).toBe(true);
    const content = chapters.map((chapter) => readHtml(chapter.html).textContent);
    expect(content.every((part) => !/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/.test(part ?? ''))).toBe(
      true
    );
    expect(content.join('')).toBe(text);
  });

  it('renders strict Word and drawing names while ignoring foreign names and attributes', async () => {
    const word = 'http://purl.oclc.org/ooxml/wordprocessingml/main';
    const relationships = 'http://purl.oclc.org/ooxml/officeDocument/relationships';
    const drawing = 'http://purl.oclc.org/ooxml/drawingml/main';
    const drawingPosition = 'http://purl.oclc.org/ooxml/drawingml/wordprocessingDrawing';
    const main = `<s:document xmlns:s="${word}" xmlns:rel="${relationships}" xmlns:d="${drawing}"
      xmlns:wp="${drawingPosition}" xmlns:x="urn:other">
      <s:body><s:p><s:pPr><s:pStyle s:val="strictHeading"/></s:pPr>
      <s:r><s:rPr><x:b/><s:i/></s:rPr><s:t>Strict heading</s:t><x:t>Ignored</x:t></s:r></s:p>
      <s:p><s:hyperlink s:anchor="missing"><s:r><s:t>Missing</s:t></s:r></s:hyperlink>
      <s:r><s:drawing><wp:docPr descr="A &amp; B"/><d:blip x:embed="ignored" rel:embed="picture"/>
      </s:drawing></s:r></s:p></s:body></s:document>`;
    const blob = await docx('', {
      'word/document.xml': main,
      'word/styles.xml': `<s:styles xmlns:s="${word}"><s:style s:styleId="strictHeading">
        <s:pPr><s:outlineLvl s:val="1"/></s:pPr></s:style></s:styles>`,
      'word/_rels/document.xml.rels': `<Relationships xmlns="${PACKAGE_REL_NS}">
        <Relationship Id="picture" Type="${relationships}/image" Target="media/strict.png"/>
        </Relationships>`,
      'word/media/strict.png': new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    });
    const book = await importDocx(blob, 'word-strict.docx');
    const rendered = readHtml((await getBookChapters(book.pathHash))[0]!.html);
    expect(book.toc).toMatchObject([{ title: 'Strict heading', chapterIndex: 0 }]);
    expect(rendered.querySelector('h2 > em')?.textContent).toBe('Strict heading');
    expect(rendered.querySelector('strong')).toBeNull();
    expect(rendered.textContent).toBe('Strict headingMissing');
    expect(rendered.querySelector('a')?.getAttributeNames()).toEqual([]);
    expect(rendered.querySelector('img')?.getAttribute('alt')).toBe('A & B');
    expect(rendered.querySelector('img')?.getAttribute('data-asset')).toBe('word/media/strict.png');
  });

  it('keeps list starts, formats and nested numbering', async () => {
    const item = (depth: number, text: string) =>
      `<w:p><w:pPr><w:numPr><w:ilvl w:val="${depth}"/>` +
      `<w:numId w:val="1"/></w:numPr></w:pPr>${run(text)}</w:p>`;
    const numbering =
      `<w:numbering xmlns:w="${WORD_NS}"><w:abstractNum w:abstractNumId="1">` +
      '<w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/></w:lvl>' +
      '<w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="lowerLetter"/></w:lvl></w:abstractNum>' +
      '<w:num w:numId="1"><w:abstractNumId w:val="1"/><w:lvlOverride w:ilvl="0">' +
      '<w:startOverride w:val="3"/></w:lvlOverride></w:num></w:numbering>';
    const blob = await docx(item(0, 'Main') + item(1, 'Nested') + item(0, 'Next'), {
      'word/numbering.xml': numbering,
    });
    const book = await importDocx(blob, 'word-lists.docx');
    const rendered = readHtml((await getBookChapters(book.pathHash))[0]!.html);
    expect(
      Array.from(rendered.querySelectorAll('ol')).map((list) => [
        list.start,
        list.type,
        list.textContent,
      ])
    ).toEqual([
      [3, '1', 'Main'],
      [1, 'a', 'Nested'],
      [4, '1', 'Next'],
    ]);
  });

  it('resolves forward links across chapter batches at the staged path', async () => {
    const link = paragraph(`<w:hyperlink w:anchor="later">${run('Jump')}</w:hyperlink>`);
    const headings = Array.from(
      { length: 16 },
      (_, index) => paragraph(run(`Heading ${index}`), 'Heading1') + link
    ).join('');
    const target = paragraph('<w:bookmarkStart w:name="later"/>' + run('Target'), 'Heading1');
    const blob = await docx(link + headings + target);
    const pathHash = 'staged-docx';
    const progress = vi.fn();
    const book = await new DocxParser().parse({
      blob,
      pathHash,
      fileName: 'book.docx',
      relativePath: 'books/book.docx',
      fileSize: blob.size,
      onProgress: progress,
    });
    const chapters = await getBookChapters(pathHash);
    expect(chapters).toHaveLength(18);
    for (const chapter of chapters.slice(0, -1)) {
      const anchor = readHtml(chapter.html).querySelector('a')!;
      expect(anchor.getAttribute('data-docx-chapter')).toBe('17');
      expect(anchor.hash).toBe('#docx-bookmark-0');
    }
    expect(readHtml(chapters[17]!.html).querySelector('#docx-bookmark-0')).toBeTruthy();
    expect(book.title).toBe('book');
    expect(await getBookMetadata(pathHash)).toBeUndefined();
    expect(progress).not.toHaveBeenCalledWith({ stage: 'saving', percent: 100 });
  });

  it('closes the package on cancellation during document feeding', async () => {
    const blob = await docx(paragraph(run('a'.repeat(100_000))));
    const pathHash = 'cancelled-docx';
    const controller = new AbortController();
    const close = vi.spyOn(ZipReader.prototype, 'close');
    try {
      await expect(
        new DocxParser().parse(
          {
            blob,
            pathHash,
            fileName: 'book.docx',
            relativePath: 'book.docx',
            fileSize: blob.size,
            onProgress: () => controller.abort(),
          },
          controller.signal
        )
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(close).toHaveBeenCalledOnce();
      expect(await getBookMetadata(pathHash)).toBeUndefined();
      expect(await getBookChapters(pathHash)).toEqual([]);
    } finally {
      close.mockRestore();
    }
  });

  it('remaps positions when a cached DOCX upgrade moves text between stable chapter IDs', async () => {
    const store = new IndexedDBFallbackFileStore();
    const fileName = 'shifted-boundary.docx';
    const styledRun = (text: string) =>
      `<w:r><w:rPr><w:sz w:val="28"/></w:rPr><w:t>${text}</w:t></w:r>`;
    const styledParagraph = paragraph(styledRun('x').repeat(1600));
    const target = paragraph(
      styledRun('Before &amp; ') + styledRun('&lt;target&gt; ') + run('sentence here')
    );
    const trailingParagraph = paragraph(run('A'.repeat(9500)));
    const source = await docx(styledParagraph.repeat(3) + target + trailingParagraph.repeat(4));
    await store.writeFromStream(fileName, source.stream());
    const request = { opfsKey: fileName, relativePath: fileName, fileName };
    const imported = await ingestFromOpfs(request, store);
    if (imported.kind !== 'book') throw new Error('Expected book');
    const current = imported.metadata;
    expect(current.chapterIds).toEqual(['docx-0', 'docx-1']);
    const previous = {
      ...current,
      parserVersion: current.parserVersion! - 1,
      chapterWeights: [current.totalChars - 9500, 9500],
    };
    // Before sheet run markup, the character limit split this book at the last paragraph.
    expect(current.chapterWeights).toEqual([3200, current.totalChars - 3200]);
    await putBookMetadata(previous);
    const contextBefore = 'Before & <target> ';
    const anchor = {
      chapterId: 'docx-0',
      chapterIndex: 0,
      blockIndex: 3,
      charOffset: contextBefore.length,
      contextBefore,
      contextAfter: 'sentence here',
      globalPercent: 11.25,
      updatedAt: 1,
    };
    const bookmark = { id: 'keep', label: 'Target', createdAt: 1, anchor };
    await putBookState({
      pathHash: previous.pathHash,
      updatedAt: 1,
      percent: anchor.globalPercent,
      anchor,
      bookmarks: [bookmark],
    });

    vi.stubGlobal('DOMParser', undefined);
    const upgraded = await ingestFromOpfs({ ...request, expectedEdition: previous }, store).finally(
      () => vi.unstubAllGlobals()
    );
    expect(upgraded).toMatchObject({
      kind: 'book',
      metadata: {
        parserVersion: current.parserVersion,
        chapterIds: current.chapterIds,
        chapterWeights: current.chapterWeights,
      },
    });
    const moved = { chapterId: 'docx-1', chapterIndex: 1, blockIndex: 1 };
    const saved = await getBookState(current.pathHash);
    expect(saved).toMatchObject({
      percent: anchor.globalPercent,
      anchor: { ...moved, charOffset: anchor.charOffset, globalPercent: anchor.globalPercent },
      bookmarks: [{ ...bookmark, anchor: { ...anchor, ...moved } }],
    });
  });

  it('discards a written replacement batch and keeps the active edition on cancellation', async () => {
    const store = new IndexedDBFallbackFileStore();
    const fileName = 'rollback-docx.docx';
    const source = await docx(paragraph(run('Original')));
    await store.writeFromStream(fileName, source.stream());
    const request = { opfsKey: fileName, relativePath: fileName, fileName };
    const first = await ingestFromOpfs(request, store);
    if (first.kind !== 'book') throw new Error('Expected book');
    const original = first.metadata;
    const originalChapters = await getBookChapters(original.pathHash);
    const replacement = await docx(paragraph(run('Replacement'), 'Heading1').repeat(12));
    const replacementKey = 'new-rollback-docx';
    await store.writeFromStream(replacementKey, replacement.stream());

    const controller = new AbortController();
    const onProgress = vi.fn();
    const actual = await vi.importActual<typeof import('@/storage/db')>('@/storage/db');
    let stageHash: string | undefined;
    const write = vi.mocked(putChaptersBatch).mockImplementationOnce(async (chapters) => {
      await actual.putChaptersBatch(chapters);
      stageHash = chapters[0]!.pathHash;
      expect(stageHash).not.toBe(original.pathHash);
      expect(await getBookChapters(stageHash)).toHaveLength(8);
      controller.abort();
    });
    try {
      await expect(
        ingestFromOpfs(
          { ...request, opfsKey: replacementKey, signal: controller.signal, onProgress },
          store
        )
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(stageHash).toBeDefined();
      expect(await getBookMetadata(stageHash!)).toBeUndefined();
      expect(await getBookChapters(stageHash!)).toEqual([]);
      expect(await getBookMetadata(original.pathHash)).toEqual(original);
      expect(await getBookChapters(original.pathHash)).toEqual(originalChapters);
      expect(await (await store.getFile(fileName))?.arrayBuffer()).toEqual(
        await source.arrayBuffer()
      );
      expect(onProgress).not.toHaveBeenCalledWith({ stage: 'saving', percent: 100 });
    } finally {
      write.mockRestore();
    }
  });

  it.each(['declared size', 'inflated size', 'abort'] as const)(
    'guards referenced image entries against %s',
    async (mode) => {
      const assetId = 'word/media/test.png';
      const pathHash = 'image-guard-' + mode;
      const blob = await docx(
        paragraph('<w:r><w:drawing><a:blip r:embed="picture"/></w:drawing></w:r>'),
        {
          'word/_rels/document.xml.rels': `<Relationships xmlns="${PACKAGE_REL_NS}">
            <Relationship Id="picture" Type="${REL_NS}/image" Target="media/test.png"/>
            </Relationships>`,
          [assetId]: new Uint8Array([137, 80, 78, 71]),
        }
      );
      const controller = new AbortController();
      const tooLarge = 32 * 1024 * 1024 + 1;
      const imageRead = vi.fn();
      const getEntries = ZipReader.prototype.getEntriesGenerator;
      const entries = vi
        .spyOn(ZipReader.prototype, 'getEntriesGenerator')
        .mockImplementation(async function* (this: ZipReader<unknown>, options) {
          for await (const entry of getEntries.call(this, options)) {
            if (!entry.directory && entry.filename === assetId) {
              if (mode === 'declared size') entry.uncompressedSize = tooLarge;
              vi.spyOn(entry, 'getData').mockImplementation(async (stream, options) => {
                imageRead(options?.signal);
                if (!(stream instanceof WritableStream)) throw new Error('Expected image stream');
                if (mode === 'abort') controller.abort();
                const writer = stream.getWriter();
                try {
                  await writer.write(new Uint8Array(mode === 'inflated size' ? tooLarge : 4));
                  await writer.close();
                } finally {
                  writer.releaseLock();
                }
              });
            }
            yield entry;
          }
          return true;
        });
      const close = vi.spyOn(ZipReader.prototype, 'close');
      try {
        const parsing = new DocxParser().parse(
          { blob, pathHash, fileName: 'book.docx', relativePath: 'book.docx', fileSize: blob.size },
          controller.signal
        );
        if (mode === 'declared size') {
          await parsing;
          expect(imageRead).not.toHaveBeenCalled();
          expect((await getBookChapters(pathHash))[0]!.html).not.toContain('data-asset');
        } else {
          if (mode === 'abort') await expect(parsing).rejects.toMatchObject({ name: 'AbortError' });
          else await expect(parsing).rejects.toThrow('DOCX image part is too large');
          expect(imageRead).toHaveBeenCalledExactlyOnceWith(controller.signal);
        }
        expect(await getAsset(pathHash, assetId)).toBeUndefined();
        expect(close).toHaveBeenCalledOnce();
      } finally {
        entries.mockRestore();
        close.mockRestore();
      }
    }
  );
});
