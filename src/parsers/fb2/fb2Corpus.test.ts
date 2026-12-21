import fs from 'node:fs';
import path from 'node:path';
import 'fake-indexeddb/auto';
import { assert, beforeEach, expect, it } from 'vitest';
import { getBookChapters, getChapter, IndexedDBFallbackFileStore } from '@/storage/db';
import type { TocItem } from '@/types/book';
import { parserVersion } from '../core/parserVersion';
import { ingestFromOpfs } from '../import/ingest';
import { resetTestDatabase } from '@/storage/tests/database';
import { extractZipEntryBlob, inspectZipArchive } from '../archive/zipArchive';
import { createXmlDecoder } from '../xml/encoding';
import { decodeEntities } from '../xml/entities';

const maroderov = '-cherie-_dni_maroderov_46765.zip';
const amber = '01_Devyat_printsev_Ambera.fb2';
const lotr = 'Властелин колец(1-3).fb2';
const zykov = '10_Великие_Спящие_Эпилог_2_Безымянный_раб_10.fb2.zip';
const shtirlitz = 'Асс Павел. Штирлиц или как размножаются ежики.fb2';

function corpusPath(fileName: string): string {
  return path.resolve(process.cwd(), 'test-books', fileName);
}

async function ingestCorpusBook(fileName: string, opfsKey: string, relativePath: string) {
  const store = new IndexedDBFallbackFileStore();
  await store.writeBytes(opfsKey, new Uint8Array(fs.readFileSync(corpusPath(fileName))));
  const result = await ingestFromOpfs(
    { opfsKey, relativePath, fileName: path.posix.basename(relativePath) },
    store
  );
  assert(result.kind === 'book');
  return result.metadata;
}

function flattenToc(items: TocItem[]): TocItem[] {
  return items.flatMap((item) => [item, ...flattenToc(item.children)]);
}

beforeEach(resetTestDatabase);

// Independent of the parser's tag stack, so even shared recovery bugs are visible.
async function assertCompleteMainText(html: string) {
  const archive = new Blob([new Uint8Array(fs.readFileSync(corpusPath(maroderov)))]);
  const [entry] = await inspectZipArchive(archive);
  assert(entry);
  const source = await extractZipEntryBlob(archive, entry.entryIndex);
  const bytes = new Uint8Array(await source.arrayBuffer());
  const xml = createXmlDecoder(bytes).decode(bytes);
  const body = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(xml)?.[1];
  assert(body);
  const plain = (markup: string) =>
    decodeEntities(markup.replace(/<[^>]+>/g, '')).replace(/\s/g, '');
  // The generated front matter replaces the separate book title before section 1.
  const firstSection = body.indexOf('<section>');
  expect(firstSection).toBeGreaterThan(0);
  const expected = plain(body.slice(firstSection));
  expect(expected.length).toBeGreaterThan(3_000_000);
  expect(plain(html) === expected).toBe(true);
}

it.skipIf(!fs.existsSync(corpusPath(maroderov)))(
  'parses the full Maroderov archive beyond "серебристой пылью"',
  async () => {
    const meta = await ingestCorpusBook(maroderov, 'raw_maroderov_zip', 'local/' + maroderov);
    expect(meta.chapterCount).toBe(105);
    expect(meta.totalChars).toBeGreaterThan(4_500_000);
    expect(meta.parserVersion).toBe(parserVersion('fb2'));
    expect(meta.toc).toHaveLength(105);
    expect(meta.toc[0]).toMatchObject({ chapterIndex: 0 });
    expect(meta.toc[1]).toMatchObject({ title: 'Анотация' });
    expect(meta.toc[30]).toMatchObject({ title: 'I Hate Everything About You', chapterIndex: 30 });
    expect(meta.toc[104]).toMatchObject({ title: 'КОНЕЦ', chapterIndex: 104 });

    const chapters = await getBookChapters(meta.pathHash);
    expect(chapters).toHaveLength(105);
    expect(chapters[30]?.title).toBe('I Hate Everything About You');
    expect(chapters[30]?.html).toContain('серебристой пылью');
    expect(chapters[30]?.html).toContain('...1977 год...');
    expect(chapters[31]?.title).toBe('Отметины и Метки');
    expect(chapters[31]?.charCount).toBeGreaterThan(1000);
    expect(chapters[103]?.title).toBe('Эпилог');
    expect(chapters[103]?.charCount).toBeGreaterThan(1000);
    expect(chapters[104]?.title).toBe('КОНЕЦ');
    expect(chapters[104]?.html).toContain('fanfics.me/fic46765');
    await assertCompleteMainText(
      chapters
        .slice(1)
        .map((chapter) => chapter.html)
        .join('')
    );
  }
);

it.skipIf(!fs.existsSync(corpusPath(amber)))(
  'extracts the table of contents from Amber',
  async () => {
    const meta = await ingestCorpusBook(amber, 'raw_amber', 'test-books/' + amber);
    expect(meta.chapterCount).toBe(14);
    expect(meta.toc).toHaveLength(14);
    expect(meta.toc[0]?.chapterIndex).toBe(0);
    expect(meta.toc[1]).toMatchObject({ title: 'Глава 1', chapterIndex: 1 });
    expect(meta.toc[13]).toMatchObject({ title: 'Глава 13', chapterIndex: 13 });
  }
);

it.skipIf(!fs.existsSync(corpusPath(lotr)))(
  'extracts nested navigation from The Lord of the Rings',
  async () => {
    const meta = await ingestCorpusBook(lotr, 'raw_lotr', 'test-books/' + lotr);
    expect(meta.toc.length).toBeGreaterThanOrEqual(8);
    expect(meta.toc[0]?.chapterIndex).toBe(0);
    expect(meta.toc[1]).toMatchObject({ title: 'ВЛАСТЕЛИН КОЛЕЦ', chapterIndex: 1 });

    const guardians = meta.toc.find((item) => item.title === 'ХРАНИТЕЛИ');
    expect(guardians).toBeDefined();
    expect(guardians?.children.map((item) => item.title)).toEqual(['КНИГА I', 'КНИГА II']);
    expect(guardians?.children[0]?.children).toHaveLength(12);
    expect(guardians?.children[0]?.children[0]?.title).toBe('Глава I ДОЛГОЖДАННОЕ УГОЩЕНИЕ');

    for (const item of flattenToc(meta.toc)) {
      expect(item.chapterIndex).toBeGreaterThanOrEqual(0);
      expect(item.chapterIndex).toBeLessThan(meta.chapterCount);
    }
  }
);

it.skipIf(!fs.existsSync(corpusPath(zykov)))(
  'renders Zykov front matter and chapter markup',
  async () => {
    const meta = await ingestCorpusBook(zykov, 'raw_zykov_zip', 'test-books/' + zykov);
    expect(meta.language).toBe('ru');
    const front = await getChapter(meta.pathHash, 0);
    expect(front?.chapterId).toBe('front-matter');
    expect(front?.html).toContain('fb2-front-cover');
    expect(front?.html).toContain('Дорога домой • 10');
    const chapter = await getChapter(meta.pathHash, 1);
    expect(chapter?.title).toBe('Прологус');
    expect(chapter?.html).not.toContain('<hr');
  }
);

it.skipIf(!fs.existsSync(corpusPath(shtirlitz)))(
  'parses repeated names inside one FB2 author element',
  async () => {
    const meta = await ingestCorpusBook(shtirlitz, 'raw_shtirlitz', 'local/shtirlitz.fb2');
    expect(meta.authors).toEqual(['Павел Николаевич Асс', 'Нестор Онуфриевич Бегемотов']);
  }
);
