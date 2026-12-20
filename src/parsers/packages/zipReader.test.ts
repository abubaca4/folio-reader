import { BlobWriter, TextReader, ZipReader, ZipWriter } from '@zip.js/zip.js';
import { expect, it, vi } from 'vitest';
import { withEpubEntries } from './epubEntries';
import { withZipReader } from './zipReader';

it('closes the ZIP reader after successful and failed work', async () => {
  const close = vi.spyOn(ZipReader.prototype, 'close');
  const invalid = new Blob(['invalid ZIP']);
  try {
    await expect(withZipReader(invalid, async () => 'result')).resolves.toBe('result');
    const readFailure = new Error('Read failed');
    await expect(
      withZipReader(invalid, async () => {
        throw readFailure;
      })
    ).rejects.toBe(readFailure);
    await expect(withZipReader(invalid, (reader) => reader.getEntries())).rejects.toThrow(
      'File format is not recognized'
    );
    expect(close).toHaveBeenCalledTimes(3);
  } finally {
    close.mockRestore();
  }
});

it('normalizes decoded EPUB references with escaped leading and embedded separators', async () => {
  const writer = new ZipWriter(new BlobWriter(), { useWebWorkers: false });
  await writer.add('OPS/book.opf', new TextReader('<package/>'));
  await withEpubEntries(await writer.close(), async (findEntry) => {
    expect(findEntry('%2FOPS%5Cbook.opf')?.filename).toBe('OPS/book.opf');
  });
});
