import { expect, it } from 'vitest';
import { TolerantXmlStreamParser } from '../tolerantXmlStream';

it('closes a broken paragraph before its sibling and ignores the orphan inline close', async () => {
  const events: string[] = [];
  const parser = new TolerantXmlStreamParser({
    onOpenTag(name) {
      events.push(`<${name}>`);
    },
    onText(text) {
      events.push(text);
    },
    async onCloseTag(name) {
      await Promise.resolve();
      events.push(`</${name}>`);
    },
  });
  await parser.write('<section><p><emphasis>first<p>second</emphasis></p></section>');
  const next = '<section><title><p>next</p></title><p><strong>end</strong></p></section>';
  await parser.write(next);
  await parser.close();
  expect(events.join('')).toBe(
    '<section><p><emphasis>first</emphasis></p><p>second</p></section>' + next
  );
});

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

it('closes incompatible block chains before delivering new tags across chunk boundaries', async () => {
  const seen: string[] = [];
  const parser = new TolerantXmlStreamParser({
    onOpenTag(name) {
      seen.push(`<${name}>`);
    },
    onText(text) {
      seen.push(text);
    },
    async onCloseTag(name) {
      await Promise.resolve();
      seen.push(`</${name}>`);
    },
  });
  const source =
    '<fictionbook><description><title-info><annotation><p>Blurb<body>' +
    '<section><title><p><style><extra>First</extra></style><p>Chapter</p></title>' +
    '<p><emphasis>Opening<poem><title><p>Poem</p></title><stanza><v>Line' +
    '<v>Second<stanza><v>Third<table><tr><td>A<th><p>B<tr><td>C' +
    '<cite><p>Quote<text-author>Writer<epigraph><cite><p>Epigraph</p></cite></epigraph>' +
    '<subtitle>Heading<p>Next</p><subtitle><strong>Styled heading</strong><p>More</p>' +
    '<section><p>Nested</p></section><p>After</section><binary>First' +
    '<binary>Second</binary><body><p>End</emphasis></body></fictionbook>';
  for (let i = 0; i < source.length; i += 7) {
    await parser.write(source.slice(i, i + 7));
  }
  await parser.close();
  expect(seen.join('')).toBe(
    '<fictionbook><description><title-info><annotation><p>Blurb</p></annotation></title-info>' +
      '</description><body><section><title><p><style><extra>First</extra></style></p>' +
      '<p>Chapter</p></title><p><emphasis>Opening</emphasis></p>' +
      '<poem><title><p>Poem</p></title><stanza><v>Line</v><v>Second</v></stanza>' +
      '<stanza><v>Third</v></stanza></poem><table><tr><td>A</td><th><p>B</p></th></tr>' +
      '<tr><td>C</td></tr></table><cite><p>Quote</p><text-author>Writer</text-author></cite>' +
      '<epigraph><cite><p>Epigraph</p></cite></epigraph><subtitle>Heading</subtitle><p>Next</p>' +
      '<subtitle><strong>Styled heading</strong></subtitle><p>More</p>' +
      '<section><p>Nested</p></section>' +
      '<p>After</p></section></body><binary>First</binary><binary>Second</binary>' +
      '<body><p>End</p></body></fictionbook>'
  );
});

it('keeps compatible FB2 wrappers and direct verse or images used by existing books', () => {
  const valid =
    '<fictionbook><description><title-info><book-title><p>Book</p></book-title>' +
    '<annotation><image/><p>Summary</p></annotation></title-info></description>' +
    '<body><section><title><p>Chapter</p><p>one</p></title>' +
    '<emphasis><extra><p>Styled <image/></p></extra></emphasis>' +
    '<subtitle><p>Subheading</p></subtitle><poem><v>Verse</v>' +
    '<stanza><image/><epigraph><v>More verse</v></epigraph></stanza></poem>' +
    '<table><tr><td><p>Cell text</p></td></tr></table>' +
    '<section><p>Nested</p></section></section></body></fictionbook>';
  const seen: string[] = [];
  const parser = new TolerantXmlStreamParser({
    onOpenTag(name) {
      seen.push(`<${name}>`);
    },
    onText(text) {
      seen.push(text);
    },
    onCloseTag(name) {
      seen.push(`</${name}>`);
    },
  });
  parser.write(valid);
  parser.close();
  expect(seen.join('')).toBe(valid.replaceAll('<image/>', '<image></image>'));
});
