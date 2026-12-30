import type { FileEntry } from '@zip.js/zip.js';
import { createZipXmlParser, readZipXml } from '../xml/strictZipXml';

export const FB3_BODY_NS = 'http://www.fictionbook.org/FictionBook3/body';

export function createFb3XmlParser() {
  return createZipXmlParser('FB3');
}

export function readFb3Xml(
  entry: FileEntry,
  parser: ReturnType<typeof createFb3XmlParser>,
  options: Omit<Parameters<typeof readZipXml>[2], 'format'>
) {
  return readZipXml(entry, parser, { ...options, format: 'FB3' });
}
