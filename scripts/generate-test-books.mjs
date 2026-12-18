import { createWriteStream, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BlobWriter, TextReader, ZipWriter } from '@zip.js/zip.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.resolve(__dirname, '../test-books');
mkdirSync(outDir, { recursive: true });

const PARAGRAPH_TEXT =
  'On the edge of the obsidian sea, the archivist opened the heavy brass-bound ledger and traced the faded ink lines that chronicled three centuries of orbital voyages, forgotten star charts, and quiet observatories perched above cloud-wreathed ridges. ';

async function generateLargeFb2() {
  const targetPath = path.join(outDir, 'synthetic-large-8mb.fb2');
  const ws = createWriteStream(targetPath, { encoding: 'utf8' });
  let streamError = null;
  ws.on('error', (err) => {
    streamError = err;
  });

  const write = (chunk) =>
    new Promise((resolve, reject) => {
      if (streamError) {
        reject(streamError);
        return;
      }
      if (!ws.write(chunk)) {
        ws.once('drain', resolve);
      } else {
        resolve();
      }
    });

  await write(`<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0" xmlns:l="http://www.w3.org/1999/xlink">
  <description>
    <title-info>
      <genre>sf</genre>
      <author><first-name>Synthetic</first-name><last-name>Benchmark</last-name></author>
      <book-title>Synthetic 8+ MB Stress FB2</book-title>
      <annotation><p>Generated multi-chapter FB2 (> 8 MB pure text) for streaming parser verification.</p></annotation>
      <date value="2026">2026</date>
      <lang>en</lang>
    </title-info>
  </description>
  <body>
`);

  const chapters = 120;
  const paragraphsPerChapter = 320; // ~8.8 MB total pure text

  for (let c = 1; c <= chapters; c++) {
    await write(
      `    <section id="sec-${c}">\n      <title><p>Chapter ${c}: Horizon Segment ${c}</p></title>\n`
    );
    for (let p = 1; p <= paragraphsPerChapter; p++) {
      const noteRef = p === 5 ? `<a l:href="#fn-${c}" type="note">[${c}]</a>` : '';
      await write(`      <p>[${c}.${p}] ${PARAGRAPH_TEXT}${noteRef}</p>\n`);
    }
    await write(`    </section>\n`);
  }

  await write(`  </body>\n  <body name="notes">\n`);
  for (let c = 1; c <= chapters; c++) {
    await write(
      `    <section id="fn-${c}"><title><p>${c}</p></title><p>Synthetic footnote for chapter ${c}.</p></section>\n`
    );
  }
  await write(`  </body>\n</FictionBook>\n`);

  await new Promise((resolve, reject) => {
    ws.on('finish', resolve);
    ws.on('error', reject);
    ws.end();
  });
  console.log(`Generated ${targetPath}`);
}

async function generateLargeEpub() {
  const targetPath = path.join(outDir, 'synthetic-multi-chapter.epub');
  const writer = new ZipWriter(new BlobWriter('application/epub+zip'), {
    useWebWorkers: false,
  });

  await writer.add('mimetype', new TextReader('application/epub+zip'));
  await writer.add(
    'META-INF/container.xml',
    new TextReader(`<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`)
  );

  const chapterCount = 40;
  const manifestItems = [
    '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>',
  ];
  const spineItems = [];
  const navItems = [];

  for (let i = 1; i <= chapterCount; i++) {
    manifestItems.push(
      `<item id="ch${i}" href="text/ch${i}.xhtml" media-type="application/xhtml+xml"/>`
    );
    spineItems.push(`<itemref idref="ch${i}"/>`);
    navItems.push(`<li><a href="text/ch${i}.xhtml">Chapter ${i}</a></li>`);
  }

  await writer.add(
    'OEBPS/content.opf',
    new TextReader(`<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>Synthetic Multi-Chapter EPUB</dc:title>
    <dc:creator>Synthetic Benchmark</dc:creator>
    <dc:language>en</dc:language>
  </metadata>
  <manifest>${manifestItems.join('\n    ')}</manifest>
  <spine>${spineItems.join('\n    ')}</spine>
</package>`)
  );

  await writer.add(
    'OEBPS/nav.xhtml',
    new TextReader(`<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2026/ops">
  <body><nav epub:type="toc"><ol>${navItems.join('')}</ol></nav></body>
</html>`)
  );

  for (let i = 1; i <= chapterCount; i++) {
    const paragraphs = Array.from(
      { length: 60 },
      (_, idx) => `<p>[${i}.${idx + 1}] ${PARAGRAPH_TEXT}</p>`
    ).join('\n');
    await writer.add(
      `OEBPS/text/ch${i}.xhtml`,
      new TextReader(`<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
  <body>
    <h1>Chapter ${i}</h1>
    <p>Intro with footnote<a epub:type="noteref" href="#fn-${i}">[${i}]</a>.</p>
    ${paragraphs}
    <aside epub:type="footnote" id="fn-${i}"><p>EPUB footnote for chapter ${i}.</p></aside>
  </body>
</html>`)
    );
  }

  const blob = await writer.close();
  const buf = Buffer.from(await blob.arrayBuffer());
  writeFileSync(targetPath, buf);
  console.log(`Generated ${targetPath}`);
}

await generateLargeFb2();
await generateLargeEpub();
