import { loaders } from '../core/loaders';
import {
  archiveMemberFormat,
  bookAccept,
  bookOpenAccept,
  usesDedicatedWorker,
} from '../core/formats';
import { isBrowsableCloudBookFileName, isSupportedCloudBookFileName } from '@/storage/providers';
import { expect, it, vi } from 'vitest';
import { inferBookFormatFromFileName, parserRegistry } from '../registry';

vi.mock('../fb2/fb2Parser', () => {
  throw new Error('Unexpected FB2 load');
});
vi.mock('../fb3/fb3Parser', () => {
  throw new Error('Unexpected FB3 load');
});
vi.mock('../epub/epubParser', () => {
  throw new Error('Unexpected EPUB load');
});
vi.mock('../legacyWord/doc/docParser', () => {
  throw new Error('Unexpected DOC load');
});
vi.mock('../docx/docxParser', () => {
  throw new Error('Unexpected DOCX load');
});
vi.mock('../legacyWord/rtf/rtfParser', () => {
  throw new Error('Unexpected RTF load');
});
vi.mock('../fixedPage/pdfParser', () => {
  throw new Error('Unexpected PDF load');
});
vi.mock('../fixedPage/djvuParser', () => {
  throw new Error('Unexpected DjVu load');
});
vi.mock('../markdown/markdownParser', () => {
  throw new Error('Unexpected Markdown load');
});

const { onTxtLoad } = vi.hoisted(() => ({ onTxtLoad: vi.fn() }));
vi.mock('../txt/txtParser', async (importOriginal) => {
  onTxtLoad();
  return importOriginal();
});

it('discovers formats before loading a handler', async () => {
  await import('../index');
  for (const format of [
    'fb2',
    'fb3',
    'epub',
    'doc',
    'docx',
    'rtf',
    'txt',
    'md',
    'pdf',
    'djvu',
  ] as const) {
    expect(inferBookFormatFromFileName('Book.' + format)).toBe(format);
    expect(parserRegistry.getByFormat(format)).toBeUndefined();
  }
  expect(onTxtLoad).not.toHaveBeenCalled();
});

it('separates picker, archive and provider suffixes', () => {
  expect(parserRegistry.listSupportedExtensions().join(',')).toBe(bookAccept);
  expect(inferBookFormatFromFileName('NOVEL.FB2.ZIP')).toBe('fb2');
  expect(inferBookFormatFromFileName('x.DJV')).toBe('djvu');
  expect(inferBookFormatFromFileName('guide.MARKDOWN')).toBe('md');
  for (const suffix of ['.FB3', '.MD', '.MARKDOWN']) {
    expect(isSupportedCloudBookFileName('guide' + suffix)).toBe(true);
    expect(isBrowsableCloudBookFileName('guide' + suffix)).toBe(true);
  }
  for (const suffix of ['.7z', '.rar']) {
    expect(isSupportedCloudBookFileName('a' + suffix)).toBe(true);
    expect(bookAccept).not.toContain(suffix);
  }
  for (const suffix of ['.azw3', '.mobi', '.odt']) {
    expect(bookOpenAccept.split(',')).toContain(suffix);
    expect(bookAccept.split(',')).not.toContain(suffix);
    expect(isBrowsableCloudBookFileName('BOOK' + suffix.toUpperCase())).toBe(true);
    expect(isSupportedCloudBookFileName('book' + suffix)).toBe(false);
    expect(archiveMemberFormat('book' + suffix)).toBeUndefined();
  }
  for (const suffix of bookAccept.split(',')) {
    const name = 'book' + suffix.toUpperCase();
    expect(archiveMemberFormat(name)).toBe(
      ['.txt', '.epub', '.fb2'].includes(suffix) ? suffix.slice(1) : undefined
    );
    expect(usesDedicatedWorker(name)).toBe(['.pdf', '.djvu', '.djv'].includes(suffix));
  }
});

it('retries failed loads, joins concurrent callers and respects registration during loading', async () => {
  const load = vi.spyOn(loaders, 'txt').mockRejectedValueOnce(new Error('offline'));
  await expect(parserRegistry.getOrLoadByFormat('txt')).rejects.toThrow('offline');
  const first = parserRegistry.getOrLoadByFormat('txt');
  const second = parserRegistry.getOrLoadByFormat('txt');
  const override = {
    format: 'txt' as const,
    extensions: ['.log'],
    canParse: (name: string) => name.endsWith('.log'),
    ingest: vi.fn(),
    parse: vi.fn(),
  };
  parserRegistry.register(override);
  expect(await first).toBe(override);
  expect(await second).toBe(override);
  expect(load).toHaveBeenCalledTimes(2);
  expect(await parserRegistry.findOrLoadForFileName('a.log')).toBe(override);
  load.mockRestore();
});
