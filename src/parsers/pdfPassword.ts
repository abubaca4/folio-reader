// PDF.js rejects encrypted documents with a PasswordException:
// code 1 = a password is required and none/wrong was supplied as the first
// attempt, code 2 = the supplied password is incorrect. Errors crossing the
// worker boundary lose their class, so detect them structurally.
export function pdfPasswordErrorCode(error: unknown): 1 | 2 | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const { name, code } = error as { name?: unknown; code?: unknown };
  if (name !== 'PasswordException') return undefined;
  return code === 2 ? 2 : code === 1 ? 1 : undefined;
}

// Device-local only, like the stored WebDAV credentials: a book password is
// a credential for one file on this device and must never enter the synced
// progress index or settings. Keyed by pathHash (stable across reopen on
// this device for the same source path); a replaced file at the same path
// simply fails with code 2 and the stored value is forgotten.
const STORAGE_KEY = 'folio-pdf-passwords-v1';
const memoryFallback = new Map<string, string>();

function storage(): Storage | undefined {
  try {
    return typeof window !== 'undefined' ? window.localStorage : undefined;
  } catch {
    return undefined;
  }
}

function readStore(): Record<string, string> {
  try {
    const raw = storage()?.getItem(STORAGE_KEY);
    if (!raw) return Object.fromEntries(memoryFallback);
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const store: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'string') store[key] = value;
    }
    return store;
  } catch {
    return Object.fromEntries(memoryFallback);
  }
}

function writeStore(store: Record<string, string>) {
  memoryFallback.clear();
  for (const [key, value] of Object.entries(store)) memoryFallback.set(key, value);
  try {
    storage()?.setItem(STORAGE_KEY, JSON.stringify(store));
  } catch {
    /* In-memory copy above still serves this session. */
  }
}

export function recallPdfPassword(pathHash: string): string | undefined {
  return readStore()[pathHash];
}

export function rememberPdfPassword(pathHash: string, password: string) {
  const store = readStore();
  store[pathHash] = password;
  writeStore(store);
}

export function forgetPdfPassword(pathHash: string) {
  const store = readStore();
  if (!(pathHash in store)) return;
  delete store[pathHash];
  writeStore(store);
}

export function movePdfPassword(stageHash: string, targetHash: string) {
  const store = readStore();
  if (!(stageHash in store)) return;
  store[targetHash] = store[stageHash]!;
  delete store[stageHash];
  writeStore(store);
}

export function clearPdfPasswords() {
  writeStore({});
}
