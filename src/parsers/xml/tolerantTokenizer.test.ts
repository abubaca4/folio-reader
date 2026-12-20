import { describe, expect, it } from 'vitest';
import { TolerantXmlTokenizer } from './tolerantTokenizer';

describe('tolerant XML tokenization', () => {
  it('recovers quoted, unquoted and valueless attributes and split entities', () => {
    const open: unknown[] = [];
    const chunks: string[] = [];
    const parser = new TolerantXmlTokenizer({
      open: (...token) => {
        open.push(token);
      },
      close() {},
      text: (value) => chunks.push(value),
    });
    for (const piece of [
      '<p flag name=bare prefix:href="A > B &a',
      "mp; C\" single='yes'>A &am",
      'p; B &#x',
      '2603; and &unknown; &#00000000000000000000',
      '65; < 3</p>',
    ])
      parser.write(piece);
    parser.close();
    expect(open).toEqual([
      ['p', { flag: '', name: 'bare', 'prefix:href': 'A > B & C', single: 'yes' }, false],
    ]);
    expect(chunks.join('')).toBe('A & B ☃ and &unknown; A < 3');
  });

  it('recovers the next tag after an unfinished closing tag', () => {
    const tags: string[] = [];
    const parser = new TolerantXmlTokenizer({
      open: (name) => {
        tags.push(name);
      },
      close: (name) => {
        tags.push(`/${name}`);
      },
      text() {},
    });
    parser.write('<p>Before</mismatched ');
    parser.write('<strong>After</strong></p>');
    parser.close();
    expect(tags).toEqual(['p', 'strong', '/strong', '/p']);
  });

  it('skips long comments and emits long CDATA before the closing delimiter', () => {
    const chunk = 'x&<'.repeat(8192);
    let textLength = 0;
    const parser = new TolerantXmlTokenizer({
      open() {},
      close() {},
      text(value) {
        expect(value.length).toBeLessThanOrEqual(chunk.length);
        textLength += value.length;
      },
    });
    parser.write('<!--');
    for (let i = 0; i < 16; i++) parser.write(chunk);
    parser.write('--');
    parser.write('><![CDATA[');
    for (let i = 0; i < 16; i++) parser.write(chunk);
    expect(textLength).toBe(16 * chunk.length);
    parser.write(']]');
    parser.write('>ok');
    parser.close();
    expect(textLength).toBe(16 * chunk.length + 2);
  });
});
