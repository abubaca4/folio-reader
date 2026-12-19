import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  clearPdfPasswords,
  forgetPdfPassword,
  recallPdfPassword,
  rememberPdfPassword,
} from '../pdfPassword';
import { pdfPasswordErrorCode } from './pdfPasswordError';

// The happy-dom window in this suite has no localStorage; install a fake one
// so the persistence path (not just the in-memory fallback) is exercised.
function installFakeStorage() {
  const map = new Map<string, string>();
  const fake = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, String(v));
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
    clear: () => map.clear(),
    key: (i: number) => [...map.keys()][i] ?? null,
    get length() {
      return map.size;
    },
  } as Storage;
  Object.defineProperty(window, 'localStorage', { value: fake, configurable: true });
  return map;
}

describe('PDF password storage and errors', () => {
  let map: Map<string, string>;
  beforeEach(() => {
    map = installFakeStorage();
    clearPdfPasswords();
  });
  afterEach(() => {
    clearPdfPasswords();
  });

  it('remembers, recalls, forgets and clears device-local passwords by pathHash', () => {
    expect(recallPdfPassword('hash-a')).toBeUndefined();
    rememberPdfPassword('hash-a', 'secret-1');
    rememberPdfPassword('hash-b', 'secret-2');
    expect(recallPdfPassword('hash-a')).toBe('secret-1');
    expect(recallPdfPassword('hash-b')).toBe('secret-2');
    // Persisted as one local, non-synced record (not a progress/settings field).
    expect(JSON.parse(map.get('folio-pdf-passwords-v1')!)).toEqual({
      'hash-a': 'secret-1',
      'hash-b': 'secret-2',
    });
    forgetPdfPassword('hash-a');
    expect(recallPdfPassword('hash-a')).toBeUndefined();
    expect(recallPdfPassword('hash-b')).toBe('secret-2');
    clearPdfPasswords();
    expect(recallPdfPassword('hash-b')).toBeUndefined();
  });

  it('treats corrupt stored data as empty and recovers on write', () => {
    map.set('folio-pdf-passwords-v1', '{not json');
    expect(recallPdfPassword('hash-a')).toBeUndefined();
    rememberPdfPassword('hash-a', 'secret');
    expect(recallPdfPassword('hash-a')).toBe('secret');
  });

  it('detects PDF.js password errors structurally', () => {
    expect(pdfPasswordErrorCode({ name: 'PasswordException', code: 1 })).toBe(1);
    expect(pdfPasswordErrorCode({ name: 'PasswordException', code: 2 })).toBe(2);
    expect(pdfPasswordErrorCode({ name: 'PasswordException', code: 3 })).toBeUndefined();
    expect(pdfPasswordErrorCode(new Error('PasswordException'))).toBeUndefined();
    expect(pdfPasswordErrorCode(null)).toBeUndefined();
    expect(pdfPasswordErrorCode(undefined)).toBeUndefined();
    expect(pdfPasswordErrorCode('PasswordException')).toBeUndefined();
  });
});
