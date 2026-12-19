import { configure, type FileEntry, Uint8ArrayWriter } from '@zip.js/zip.js';
import { createXmlDecoder } from '../xml/encoding';

let configured = false;

export function configureMetadataZip(): void {
  if (configured) return;
  configure({ useWebWorkers: false });
  configured = true;
}

export async function readMetadataXml(entry: FileEntry): Promise<string> {
  const bytes = await entry.getData(new Uint8ArrayWriter());
  return createXmlDecoder(bytes).decode(bytes);
}
