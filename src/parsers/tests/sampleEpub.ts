import { BlobWriter, TextReader, Uint8ArrayReader, ZipWriter } from '@zip.js/zip.js';
import { SAMPLE_PNG } from './sampleImage';

export async function buildSampleEpubBlob(): Promise<Blob> {
  const writer = new ZipWriter(new BlobWriter('application/epub+zip'), { useWebWorkers: false });
  await writer.add('mimetype', new TextReader('application/epub+zip'));
  await writer.add(
    'META-INF/CONTAINER.XML',
    new TextReader(`<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`)
  );
  await writer.add(
    'OEBPS/content.opf',
    new TextReader(`<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>Lazy EPUB</dc:title>
    <dc:creator>Alice Writer</dc:creator>
    <dc:language>en</dc:language>
    <meta name="cover" content="cover-img"/>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="ch1" href="text/ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch2" href="text/ch2.xhtml" media-type="application/xhtml+xml"/>
    <item id="cover-img" href="images/cover.png" media-type="image/png"/>
    <item id="fig1" href="images/fig1.png" media-type="image/png"/>
  </manifest>
  <spine>
    <itemref idref="ch1"/>
    <itemref idref="ch2"/>
  </spine>
</package>`)
  );
  await writer.add(
    'OEBPS/nav.xhtml',
    new TextReader(`<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
  <body>
    <nav epub:type="toc">
      <ol>
        <li><a href="TEXT/%63h1.xhtml#start">First Chapter</a></li>
        <li><a href="text/ch2.xhtml">Second Chapter</a></li>
      </ol>
    </nav>
  </body>
</html>`)
  );
  await writer.add(
    'OEBPS/text/%63h1.xhtml',
    new TextReader(`<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
  <body>
    <h1 id="start">First Chapter</h1>
    <p>Hello EPUB<a epub:type="noteref" href="#fn1">[1]</a>!</p>
    <img src="../images/fig1.png" alt="Figure 1"/>
    <img src="../images/missing%.png" alt="Missing"/>
    <img src="https://example.invalid/cover.png" alt="External"/>
    <aside epub:type="footnote" id="fn1"><p>EPUB note body</p></aside>
  </body>
</html>`)
  );
  await writer.add(
    'OEBPS/TEXT/CH2.XHTML',
    new TextReader(`<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <body>
    <h1>Second Chapter</h1>
    <p>Second chapter text.</p>
  </body>
</html>`)
  );
  await writer.add('OEBPS/images/cover.png', new Uint8ArrayReader(SAMPLE_PNG));
  await writer.add('OEBPS/images/fig1.png', new Uint8ArrayReader(SAMPLE_PNG));
  return writer.close();
}
