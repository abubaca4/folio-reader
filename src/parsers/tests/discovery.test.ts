import { loaders } from '../registry/loaders';
import { archiveMemberFormat, bookAccept, usesDedicatedWorker } from '../core/formats';
import { isSupportedCloudBookFileName } from '@/storage/providers';
import { expect, it, vi } from 'vitest';
import { inferBookFormatFromFileName, parserRegistry } from '../registry';

vi.mock('../fb2/fb2Parser', () => {
  throw new Error('Unexpected FB2 load');
});
vi.mock('../epub/epubParser', () => {
  throw new Error('Unexpected EPUB load');
});

it('discovers formats before loading a handler', async () => {
  await import('../index');
  for (const format of ['fb2', 'epub', 'doc', 'docx', 'rtf', 'txt', 'pdf', 'djvu'] as const) {
    expect(inferBookFormatFromFileName('Book.' + format)).toBe(format);
    expect(parserRegistry.getByFormat(format)).toBeUndefined();
  }
});

it('separates picker, archive and provider suffixes', () => {
  expect(parserRegistry.listSupportedExtensions().join(',')).toBe(bookAccept);
  expect(inferBookFormatFromFileName('NOVEL.FB2.ZIP')).toBe('fb2');
  expect(inferBookFormatFromFileName('x.DJV')).toBe('djvu');
  for (const suffix of ['.7z', '.rar']) {
    expect(isSupportedCloudBookFileName('a' + suffix)).toBe(true);
    expect(bookAccept).not.toContain(suffix);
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
