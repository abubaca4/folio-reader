import { describe, expect, it } from 'vitest';
import { TolerantXmlStreamParser } from '../tolerantXmlStream';
import { Fb2Description } from './description';

function descriptionParser() {
  const description = new Fb2Description('fallback.fb2');
  const parser = new TolerantXmlStreamParser({
    onOpenTag: (name, attrs) => {
      description.open(name, attrs);
    },
    onText: (text) => description.text(text),
    onCloseTag: (name) => {
      description.close(name);
    },
  });
  return { description, parser };
}

describe('FB2 description', () => {
  it('recovers successive names in one author and reads a namespaced cover reference', () => {
    const { description, parser } = descriptionParser();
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
    const { description, parser } = descriptionParser();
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

  it('closes unfinished metadata sections before reading their siblings', async () => {
    const { description, parser } = descriptionParser();
    await parser.write(
      '<description><title-info><author><first-name>Book Author</first-name></author>' +
        '<book-title>Book Name<src-title-info><book-title>Source Name' +
        '<document-info><author><first-name>Document Author</first-name></author><date>2002' +
        '<publish-info><book-name>Published Name</book-name><year>2005</year></description>'
    );
    await parser.close();
    expect(description.metadata).toEqual({
      title: 'Book Name',
      authors: ['Book Author'],
      genres: [],
    });
  });

  it('keeps the title-info cover and language after a series metadata extension', async () => {
    const { description, parser } = descriptionParser();
    await parser.write(
      '<description><title-info><book-title>Book</book-title><sequence name="Series"/>'
    );
    await parser.write('<custom-info info-type="sequence-url">series</custom-info>');
    await parser.write(
      '<coverpage><image l:href="#cover.png"/></coverpage><lang>ru</lang></title-info></description>'
    );
    await parser.close();
    expect(description.metadata).toMatchObject({
      title: 'Book',
      series: 'Series',
      coverAssetId: 'cover.png',
      language: 'ru',
    });
  });
});
