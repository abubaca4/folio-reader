/**
 * Runtime detection for Tauri v2 native wrapper vs Web PWA.
 */
export function isTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}
