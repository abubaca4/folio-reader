import { SAMPLE_PNG } from './sampleImage';

export function encodeBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i] ?? 0);
  }
  return btoa(bin);
}

export const SAMPLE_FB2 = `<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0" xmlns:l="http://www.w3.org/1999/xlink">
  <description>
    <title-info>
      <genre>sf</genre>
      <author><first-name>Jane</first-name><last-name>Doe</last-name></author>
      <book-title>Starlight Test</book-title>
      <annotation><p>A <strong>great</strong> test book.</p></annotation>
      <date value="2025">2025</date>
      <coverpage><image l:href="#cover.png"/></coverpage>
      <lang>en</lang>
      <sequence name="Chronicles" number="1"/>
    </title-info>
  </description>
  <body>
    <section id="part-1">
      <title><p>Part I</p></title>
      <section id="ch-1">
        <title><p>Chapter One</p></title>
        <p>First paragraph with note<a l:href="#n1" type="note">[1]</a> and &lt;script&gt;safe&lt;/script&gt;.</p>
        <image l:href="#cover.png"/>
      </section>
      <section id="ch-2">
        <title><p>Chapter Two</p></title>
        <p>Second chapter body.</p>
      </section>
    </section>
  </body>
  <body name="notes">
    <section id="n1">
      <title><p>1</p></title>
      <p>Footnote explanation here.</p>
      <section id="n1-detail"><p>Nested detail.</p></section>
    </section>
  </body>
  <binary id="cover.png" content-type="image/png">${encodeBase64(SAMPLE_PNG)}</binary>
</FictionBook>`;
