// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { measureBrowserTurns } from '../performance/browserTurns.mjs';
import sampleSizes from '../performance/sampleSizes.json' with { type: 'json' };

function fixture(returnPosition = 'initial') {
  const flag = [];
  const results = [
    { before: 'initial', position: 'second', elapsed: 10_000 },
    { before: 'second', position: returnPosition, elapsed: 10_000 },
    ...Array.from({ length: sampleSizes.browserPageTurns }, (_, index) => ({
      elapsed: index === 29 ? 10_000 : index + 1,
    })),
  ];
  const locator = { evaluate: vi.fn(), waitFor: vi.fn() };
  const page = {
    addInitScript: vi.fn(),
    setDefaultTimeout: vi.fn(),
    goto: async () => ({ ok: () => true }),
    keyboard: { press: vi.fn() },
    getByTestId: () => locator,
    evaluate: vi.fn(async (_callback, timed) => {
      if (typeof timed === 'boolean') flag.push(timed);
      else if (flag.length) return results.shift();
    }),
  };
  const context = { route: vi.fn(), newPage: async () => page, close: vi.fn() };
  return { page, context, browser: { newContext: async () => context }, flag };
}

it('warms each page in both directions, then takes the median of 30 measured turns', async () => {
  const { page, context, browser, flag } = fixture();
  await expect(measureBrowserTurns(browser, 'http://localhost:5000')).resolves.toEqual({
    turnWallMs: 15.5,
  });
  expect(page.keyboard.press.mock.calls).toEqual([
    ['ArrowRight'],
    ['ArrowLeft'],
    ...Array.from({ length: sampleSizes.browserPageTurns }, () => ['ArrowRight']),
  ]);
  expect(flag).toEqual([false, false, ...Array(sampleSizes.browserPageTurns).fill(true)]);
  expect(context.close).toHaveBeenCalledOnce();
});

it('fails before sampling and closes the context when warmup leaves a different position', async () => {
  const { page, context, browser } = fixture('wrong');
  await expect(measureBrowserTurns(browser, 'http://localhost:5000')).rejects.toThrow(
    'Browser warmup did not return to the initial'
  );
  expect(page.keyboard.press).toHaveBeenCalledTimes(2);
  expect(context.close).toHaveBeenCalledOnce();
});
