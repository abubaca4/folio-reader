import { expect, it, vi } from 'vitest';
import { inferBookFormatFromFileName, parserRegistry } from '../registry';

vi.mock('../fb2Parser', () => {
  throw new Error('Unexpected FB2 load');
});
vi.mock('../epubParser', () => {
  throw new Error('Unexpected EPUB load');
});

it('discovers formats before loading a handler', async () => {
  await import('../index');
  for (const format of ['fb2', 'epub', 'doc', 'docx', 'rtf', 'txt', 'pdf', 'djvu'] as const) {
    expect(inferBookFormatFromFileName('Book.' + format)).toBe(format);
    expect(parserRegistry.getByFormat(format)).toBeUndefined();
  }
});
