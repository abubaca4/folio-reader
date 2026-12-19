import { expect, it } from 'vitest';
import { createXmlDecoder, detectXmlEncoding } from './encoding';

const bytes = (text: string) => new TextEncoder().encode(text);

it('recognizes a complete encoding attribute before the prolog probe ends', () => {
  expect(
    detectXmlEncoding(
      bytes(`<?xml version="1.0" encoding="windows-1251"${' '.repeat(512)}?><xml/>`)
    )
  ).toBe('windows-1251');
});

it('preserves the declaration for strict decoding with a UTF-8 BOM', () => {
  const xml = bytes('\uFEFF<?xml version="1.0" encoding="unknown"?><xml/>');
  expect(detectXmlEncoding(xml)).toBe('unknown');
  expect(() => new TextDecoder(detectXmlEncoding(xml), { fatal: true })).toThrow(RangeError);
  expect(createXmlDecoder(xml).encoding).toBe('utf-8');
});
