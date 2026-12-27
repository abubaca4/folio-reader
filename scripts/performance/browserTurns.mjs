import sampleSizes from './sampleSizes.json' with { type: 'json' };
import { summarizeTimings } from './statistics.mjs';

const { browserPageTurns } = sampleSizes;

const chapterLengths = [3, 5, 240, 8, 48];
const paragraph =
  'The trail followed the river past the orchard and up toward the old stone bridge.';
const book = `<?xml version="1.0" encoding="UTF-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0">
  <description><title-info><book-title>Folio Performance Book</book-title><lang>en</lang></title-info></description>
  <body>${chapterLengths
    .map(
      (length, chapter) => `
    <section>
      <title><p>Chapter ${chapter + 1}</p></title>
      ${Array.from(
        { length },
        (_, block) => `
        <p>${block + 1}. ${paragraph} <emphasis>A pause, then the path continued.</emphasis> ${paragraph}</p>
        ${block % 9 === 4 ? '<cite><p>Across the bridge the meadow widened.</p></cite>' : ''}
      `
      ).join('')}
    </section>
  `
    )
    .join('')}</body>
</FictionBook>`;

async function openBook(page, url) {
  await page.addInitScript(() => {
    localStorage.setItem(
      'folio-reader-settings-v1',
      JSON.stringify({ readingMode: 'paginated', pageTurnAnimation: 'none' })
    );
  });
  const response = await page.goto(url);
  if (!response?.ok()) throw Error('Could not load the browser performance build.');
  await page.getByTestId('file-input').evaluate((input, xml) => {
    input.addEventListener('click', (event) => event.preventDefault(), { once: true });
    input.click();
    const transfer = new DataTransfer();
    transfer.items.add(new File([xml], 'folio-performance.fb2', { type: 'application/xml' }));
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }, book);
  await page.getByTestId('reader-chapter-content').waitFor();
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
}

async function observeTurn(page, key, timed) {
  await page.evaluate((timed) => {
    const readPosition = () => {
      const columns = document.querySelector('[data-testid="paginated-columns"]');
      const heading = columns?.querySelector('h2')?.textContent;
      if (!columns?.style.transform || !heading) return null;
      return JSON.stringify([columns.style.transform, heading]);
    };
    const before = readPosition();
    if (!before) throw Error('Missing initial paginated reader position.');
    window.folioPerformanceTurn = new Promise((resolve) => {
      let frame;
      const onKey = () => {
        const start = timed ? performance.now() : 0;
        const observe = () => {
          const current = readPosition();
          // Wait through a paint opportunity once the new position is ready.
          frame = requestAnimationFrame(
            current && current !== before ? () => finish(current) : observe
          );
        };
        const finish = (position) => {
          clearTimeout(timeout);
          resolve({ before, position, elapsed: timed ? performance.now() - start : null });
        };
        frame = requestAnimationFrame(observe);
      };
      const timeout = setTimeout(() => {
        window.removeEventListener('keydown', onKey, true);
        cancelAnimationFrame(frame);
        resolve(null);
      }, 8_000);
      window.addEventListener('keydown', onKey, { capture: true, once: true });
    });
  }, timed);
  await page.keyboard.press(key);
  const result = await page.evaluate(() => window.folioPerformanceTurn);
  if (!result) throw Error('Timed out waiting for the paginated reader to present its next page.');
  return result;
}

export async function measureBrowserTurns(browser, url) {
  const context = await browser.newContext({
    locale: 'en-US',
    viewport: { width: 390, height: 844 },
    serviceWorkers: 'block',
  });
  try {
    const origin = new URL(url).origin;
    await context.route('**/*', (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort()
    );
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    await openBook(page, url);
    const forward = await observeTurn(page, 'ArrowRight', false);
    const back = await observeTurn(page, 'ArrowLeft', false);
    if (back.position !== forward.before)
      throw Error('Browser warmup did not return to the initial paginated reader position.');
    const turns = [];
    for (let turn = 0; turn < browserPageTurns; turn++) {
      const { elapsed } = await observeTurn(page, 'ArrowRight', true);
      turns.push(elapsed);
    }
    return { turnWallMs: summarizeTimings(turns).median };
  } finally {
    await context.close();
  }
}
