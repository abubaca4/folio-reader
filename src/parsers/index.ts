import { EpubParser } from './epubParser';
import { Fb2Parser } from './fb2Parser';
import { parserRegistry } from './registry';

let registered = false;

export function ensureDefaultParsersRegistered(): void {
  if (registered) return;
  parserRegistry.register(new Fb2Parser());
  parserRegistry.register(new EpubParser());
  registered = true;
}

export * from './epubParser';
export * from './fb2Parser';
export * from './registry';
export * from './zipArchive';
