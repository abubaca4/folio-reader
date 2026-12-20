import { describe, expect, it } from 'vitest';
import { TolerantXmlStreamParser } from '../tolerantXmlStream';
import { Fb2Description } from './description';

describe('FB2 description', () => {
  it('recovers successive names in one author and reads a namespaced cover reference', () => {
    const description = new Fb2Description('fallback.fb2');
    const parser = new TolerantXmlStreamParser({
      onOpenTag: (name, attrs) => description.open(name, attrs),
      onText: (text) => description.text(text),
      onCloseTag: (name) => description.close(name),
    });
    parser.write(`<description><title-info>
      <author><first-name>Jane</first-name><last-name>Doe</last-name>
      <first-name>John</first-name><last-name>Smith</last-name></author>
      <author><nickname>Pen Name</nickname></author>
      <coverpage><image custom:href="#cover.png"/></coverpage>
      <book-title> A &amp; B </book-title>
    </title-info></description>`);
    parser.close();
    expect(description.metadata).toMatchObject({
      authors: ['Jane Doe', 'John Smith', 'Pen Name'],
      coverAssetId: 'cover.png',
      title: 'A & B',
    });
  });

  it.each([
    ['', '2025'],
    [' value="2024"', '2024'],
  ])('assembles split CDATA metadata with date attributes %s', (attributes, year) => {
    const description = new Fb2Description('fallback.fb2');
    const parser = new TolerantXmlStreamParser({
      onOpenTag: (name, attrs) => description.open(name, attrs),
      onText: (text) => description.text(text),
      onCloseTag: (name) => description.close(name),
    });
    for (const piece of [
      '<description><title-info><book-title><![CDATA[One',
      ' Book]]></book-title><genre><![CDATA[sci',
      `ence]]></genre><lang><![CDATA[e`,
      `n]]></lang><date${attributes}><![CDATA[  20`,
      '25  ]]></date></title-info></description>',
    ])
      parser.write(piece);
    parser.close();
    expect(description.metadata).toMatchObject({
      title: 'One Book',
      genres: ['science'],
      language: 'en',
      year,
    });
  });
});
