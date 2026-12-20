import { expect, it } from 'vitest';
import { TolerantXmlStreamParser } from '../tolerantXmlStream';

it('streams TolerantXmlStreamParser cleanly across tiny arbitrary chunk boundaries', () => {
  const sample =
    '<?xml version="1.0"?><FictionBook><!-- skipped comment --><body><section><title><p>Ch &amp; 1</p></title><p>Before <!-- mid --> <![CDATA[a < b & c]]> after</emphasis></p></section></body></FictionBook>';
  const events: string[] = [];
  const parser = new TolerantXmlStreamParser({
    onOpenTag: (name) => {
      events.push(`+${name.toLowerCase()}`);
    },
    onText: (txt) => events.push(`#${txt}`),
    onCloseTag: (name) => {
      events.push(`-${name.toLowerCase()}`);
    },
  });
  for (let i = 0; i < sample.length; i += 5) {
    parser.write(sample.slice(i, i + 5));
  }
  parser.close();

  expect(events).toContain('+section');
  expect(events).toContain('-section');
  expect(events).toContain('-body');
  const allText = events
    .filter((e) => e.startsWith('#'))
    .map((e) => e.slice(1))
    .join('');
  expect(allText).toContain('Ch & 1');
  expect(allText).toContain('Before  a < b & c after');
});
