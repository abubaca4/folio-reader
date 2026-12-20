import { type FileEntry, Uint8ArrayWriter } from '@zip.js/zip.js';
import { createXmlDecoder } from '../xml/encoding';

export async function readMetadataXml(entry: FileEntry): Promise<string> {
  const bytes = await entry.getData(new Uint8ArrayWriter());
  return createXmlDecoder(bytes).decode(bytes);
}
