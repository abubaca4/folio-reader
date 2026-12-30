// @vitest-environment node
import 'fake-indexeddb/auto';
import { beforeEach, expect, it, vi } from 'vitest';
import { setPlatformFileStore } from '@/platform';
import {
  clearFolioDBDataForTests,
  getAsset,
  getBookChapters,
  getBookMetadata,
  IndexedDBFallbackFileStore,
  listBooks,
} from '@/storage/db';
import { stageBookReplacement } from '@/sync/bookReplacement';
import { importBookFromOpfsFile } from '../import/client';
import { persistedOutput } from '../tests/output';
import { DiagramWorkerClient } from './diagramWorkerClient';

vi.mock('./diagramWorkerClient', async () => {
  const { renderMermaidSvg } = await import('./mermaidSvg');
  return {
    DiagramWorkerClient: {
      open: vi.fn(() => ({ render: renderMermaidSvg, close: vi.fn() })),
    },
  };
});

const store = new IndexedDBFallbackFileStore();
const fileName = 'Guide.MARKDOWN';
const diagram = '```mermaid\nflowchart LR\n  A[Start] --> B[End]\n```';

beforeEach(async () => {
  await clearFolioDBDataForTests();
  setPlatformFileStore(store);
});

async function openMarkdown(source: string) {
  const opfsKey = 'guide';
  await store.writeBytes(opfsKey, new TextEncoder().encode(source));
  const result = await importBookFromOpfsFile({ opfsKey, relativePath: fileName, fileName });
  if (result.kind !== 'book') throw new Error('Expected Markdown book');
  return result.metadata;
}

it('publishes a GFM document with nested contents, stable anchors and forward links', async () => {
  const book = await openMarkdown(
    [
      '[go][next] and [русский](#%D1%80%D0%B0%D0%B7%D0%B4%D0%B5%D0%BB)',
      '# First *heading*',
      '| Left | Right |\n| --- | ---: |\n| ~~Old~~ | **New** |',
      '- [x] Read\n- [ ] Review',
      '### Details',
      '### Details',
      '## Раздел',
      '[next]: #details-1',
    ].join('\n\n')
  );
  expect(book).toMatchObject({ format: 'md', title: 'Guide', chapterCount: 5 });
  expect(book.toc).toMatchObject([
    {
      title: 'First heading',
      chapterIndex: 1,
      children: [
        { title: 'Details', chapterIndex: 2, anchorId: 'md-heading-details' },
        { title: 'Details', chapterIndex: 3, anchorId: 'md-heading-details-1' },
        { title: 'Раздел', chapterIndex: 4, anchorId: 'md-heading-раздел' },
      ],
    },
  ]);
  await persistedOutput(book);
  const [intro, content, , duplicate] = await getBookChapters(book.pathHash);
  expect(intro!.html).toContain('href="#md-heading-details-1" data-md-chapter="3"');
  expect(intro!.html).toContain('data-md-chapter="4"');
  expect(content!.html).toContain('<div class="markdown-table" tabindex="0"><table>');
  expect(content!.html).toContain('<td align="right"><strong>New</strong>');
  expect(content!.html).toContain('<del>Old</del>');
  expect(content!.html).toContain('<input checked="" disabled="" type="checkbox">');
  expect(duplicate!.html).toContain('id="md-heading-details-1"');
});

it('escapes raw HTML even at the start of the file and only emits supported links', async () => {
  const book = await openMarkdown(
    [
      '<!doctype html>\n<script>alert(1)</script>',
      'Inline <script><img src=x onerror=alert(1)></script> also stays text.',
      '[bad](javascript:alert%281%29) [encoded](java&#115;cript:evil)',
      '[docs](https://example.test/)',
    ].join('\n\n')
  );
  const [chapter] = await getBookChapters(book.pathHash);
  expect(chapter!.html).toContain('&lt;script&gt;');
  expect(chapter!.html).not.toMatch(/<script|<img|href="javascript:/i);
  expect(chapter!.html).toContain('href="https://example.test/"');
});

it('retains only absolute credential-free HTTPS images as inert image references', async () => {
  const book = await openMarkdown(
    [
      '![**Figure** &amp; <img src=x>](https://EXAMPLE.test/image.png?a=1&amp;b=2)',
      '![Reference][image]',
      '![Relative](image.png) ![Protocol relative](//example.test/image.png)',
      '![HTTP](http://example.test/image.png) ![Data](data:image/png;base64,abc)',
      '![Script](javascript:alert%281%29) ![File](file:///image.png)',
      '![Credentials](https://user:pass@example.test/image.png) ![Malformed](https:///image.png)',
      '[image]: https://example.test/reference.png',
    ].join('\n\n')
  );
  const [chapter] = await getBookChapters(book.pathHash);
  const { html } = chapter!;
  expect(html).toContain(
    '<span data-external-image="https://example.test/image.png?a=1&amp;b=2">Figure &amp; &lt;img src=x&gt;</span>'
  );
  expect(html).toContain(
    '<span data-external-image="https://example.test/reference.png">Reference</span>'
  );
  expect(html).toContain('Relative Protocol relative');
  expect(html).toContain('HTTP Data');
  expect(html).toContain('Script File');
  expect(html).toContain('Credentials Malformed');
  expect(html.match(/data-external-image=/g)).toHaveLength(2);
  expect(html).not.toMatch(/<img|src="/i);
});

it('stores a local SVG asset and retains invalid or oversized diagrams as code', async () => {
  const tooLarge = '```mermaid\nflowchart LR\n' + 'A --> B\n'.repeat(65) + '```';
  const book = await openMarkdown(
    `${diagram}\n\n\`\`\`mermaid\nunknown text\n\`\`\`\n\n${tooLarge}`
  );
  const [chapter] = await getBookChapters(book.pathHash);
  expect(chapter!.html).toContain(
    '<div class="markdown-diagram-scroll" tabindex="0"><img class="folio-book-image markdown-diagram" data-asset="md-diagram-0"'
  );
  expect(chapter!.html).toContain('<pre tabindex="0"><code class="language-mermaid">unknown text');
  expect(chapter!.html).toContain('<pre tabindex="0"><code class="language-mermaid">flowchart LR');
  const asset = await getAsset(book.pathHash, 'md-diagram-0');
  expect(asset?.mimeType).toBe('image/svg+xml');
  const svg = await asset!.blob.text();
  expect(svg).toMatch(/^<svg /);
  expect(svg).toContain('Start');
  expect(svg).not.toMatch(/@import|<script/);
  expect(await getAsset(book.pathHash, 'md-diagram-1')).toBeUndefined();
});

it('keeps Mermaid code readable when workers are unavailable', async () => {
  vi.mocked(DiagramWorkerClient.open).mockReturnValueOnce(undefined);
  const book = await openMarkdown(diagram);
  const [chapter] = await getBookChapters(book.pathHash);
  expect(chapter!.html).toContain('<code class="language-mermaid">flowchart LR');
  expect(await getAsset(book.pathHash, 'md-diagram-0')).toBeUndefined();
});

it('bounds chapters and keeps the previous edition after a cancelled replacement', async () => {
  const book = await openMarkdown('Short paragraph.\n\n'.repeat(800));
  expect(book.chapterCount).toBeGreaterThan(1);
  const original = await getBookChapters(book.pathHash);
  expect(original.every((chapter) => chapter.blockCount <= 192)).toBe(true);
  const controller = new AbortController();
  const replacement = new TextEncoder().encode(`${diagram}\n\n# New chapter`);
  const keys = await store.listKeys();
  await expect(
    stageBookReplacement({
      book,
      fileStore: store,
      signal: controller.signal,
      write: (key) => store.writeBytes(key, replacement),
      onProgress: (progress) => {
        if (progress.stage === 'parsing' && progress.percent > 20) controller.abort();
      },
    })
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(await getBookMetadata(book.pathHash)).toEqual(book);
  expect(await getBookChapters(book.pathHash)).toEqual(original);
  expect(await store.listKeys()).toEqual(keys);
  expect(await listBooks()).toEqual([book]);
});
