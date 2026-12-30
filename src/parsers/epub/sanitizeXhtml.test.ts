import { expect, it } from 'vitest';
import { sanitizeEpubXhtml } from './sanitizeXhtml';

it('retains safe markup, fragment targets and local image references while collecting footnotes', () => {
  const parsed = sanitizeEpubXhtml(
    '<html xmlns:epub="http://www.idpf.org/2007/ops" xmlns:xlink="http://www.w3.org/1999/xlink">' +
      '<head><title>Fallback</title></head><body>' +
      '<h2 xml:id="head&amp;1" style="color:red">Safe &amp; <em>sound</em></h2>' +
      '<script><p>script text</p></script><style>style text</style>' +
      '<p onclick="ignore()"><a id="outer" href="https://example.com">Visit</a>' +
      '<a href="javascript:void(0)">Link</a><a name="alias" id="new" href="#internal"/>' +
      '<a id="ref" epub:type="noteref" href="#fn1">1</a></p>' +
      '<svg><image xml:id="svgFig" xlink:href="../art/fig.png"/></svg>' +
      '<img id="fig&amp;1" src="../art/fig.png" alt="A &quot;figure&quot;"/>' +
      '<img src="https://example.com/remote.png"/><img src="data:image/png;base64,abc"/>' +
      '<aside role="doc-footnote" id="fn1"><p>Notes &lt;here&gt;</p></aside>' +
      '</body></html>',
    'OPS/text/part.xhtml',
    'book'
  );
  expect(parsed).toMatchObject({
    title: 'Safe & sound',
    blockCount: 5,
    charCount: 'Safe & soundVisitLink1'.length,
    referencedAssets: ['OPS/art/fig.png'],
    footnotes: [{ pathHash: 'book', noteId: 'fn1', html: '<p>Notes &lt;here&gt;</p>' }],
  });
  expect(parsed.html).toBe(
    '<h2 id="head&amp;1" data-block="0">Safe &amp; <em>sound</em></h2>' +
      '<p data-block="1"><a href="https://example.com" target="_blank" rel="noopener noreferrer" id="outer">Visit</a>' +
      '<a>Link</a><span id="alias"></span><a id="new"></a>' +
      '<a href="#fn-fn1" data-footnote="fn1" class="folio-footnote-ref" id="ref">1</a></p>' +
      '<img data-asset="OPS/art/fig.png" alt="" class="folio-book-image" id="svgFig" data-block="2" />' +
      '<img data-asset="OPS/art/fig.png" alt="A &quot;figure&quot;" class="folio-book-image" id="fig&amp;1" data-block="3" />' +
      '<span data-external-image="https://example.com/remote.png" data-block="4"></span>'
  );
});

it('keeps safe external SVG images and note images inert, with escaped fallback and no asset paths', () => {
  const { html, referencedAssets, footnotes } = sanitizeEpubXhtml(
    '<body><svg><image id="svg&amp;1" href="https://example.test/fig?a=1&amp;b=2" aria-label="&lt;Fig&gt;"/></svg>' +
      '<img id="http" src="http://example.test/fig" alt="HTTP fallback"/>' +
      '<img src="//example.test/private"/><img src="https://:@example.test/private"/>' +
      '<img src="javascript:alert(1)"/><img src="file:///tmp/fig"/>' +
      '<aside role="doc-footnote" id="note"><img src="https://example.test/note" alt="A &amp; B"/></aside></body>',
    'part.xhtml',
    'book'
  );
  expect(html).toBe(
    '<span data-external-image="https://example.test/fig?a=1&amp;b=2" id="svg&amp;1" data-block="0">&lt;Fig&gt;</span>' +
      '<span id="http" data-block="1">HTTP fallback</span>'
  );
  expect(referencedAssets).toEqual([]);
  expect(footnotes[0]?.html).toBe(
    '<span data-external-image="https://example.test/note">A &amp; B</span>'
  );
});

it('preserves legacy named anchors, heuristic note links and SVG 2 image fragments', () => {
  const { html, referencedAssets } = sanitizeEpubXhtml(
    '<body><a name="old"/><a id="ref" href="#fn1">note</a>' +
      '<svg><image xml:id="svgFig" href="fig.png"/></svg></body>',
    'part.xhtml',
    'book'
  );
  expect(html).toBe(
    '<a id="old"></a><a href="#fn-fn1" data-footnote="fn1" class="folio-footnote-ref" id="ref">note</a>' +
      '<img data-asset="fig.png" alt="" class="folio-book-image" id="svgFig" data-block="0" />'
  );
  expect(referencedAssets).toEqual(['fig.png']);
});
