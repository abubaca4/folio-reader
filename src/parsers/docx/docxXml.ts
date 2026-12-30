import type { FileEntry } from '@zip.js/zip.js';
import type { SaxesTagNS } from 'saxes';
import { createZipXmlParser, readZipXml } from '../xml/strictZipXml';

const MAX_AUXILIARY_XML_BYTES = 8 * 1024 * 1024;

const OFFICE_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/';
const STRICT_NS = 'http://purl.oclc.org/ooxml/officeDocument/';

export function isWordName(uri: string): boolean {
  return (
    uri === 'http://schemas.openxmlformats.org/wordprocessingml/2006/main' ||
    uri === 'http://purl.oclc.org/ooxml/wordprocessingml/main'
  );
}

export function isDrawingName(uri: string): boolean {
  return (
    uri === 'http://schemas.openxmlformats.org/drawingml/2006/main' ||
    uri === 'http://purl.oclc.org/ooxml/drawingml/main'
  );
}

export function wordAttribute(tag: SaxesTagNS, name: string): string | undefined {
  return Object.values(tag.attributes).find(
    (attribute) => attribute.local === name && isWordName(attribute.uri)
  )?.value;
}

export function relationshipAttribute(tag: SaxesTagNS, name: string): string | undefined {
  return tag.attributes[`r:${name}`]?.uri === `${OFFICE_NS}relationships`
    ? tag.attributes[`r:${name}`]?.value
    : Object.values(tag.attributes).find(
        (attribute) =>
          attribute.local === name &&
          (attribute.uri === `${OFFICE_NS}relationships` ||
            attribute.uri === `${STRICT_NS}relationships`)
      )?.value;
}

export function createDocxXmlParser() {
  return createZipXmlParser('DOCX');
}

export function readDocxXml(
  entry: FileEntry,
  parser: ReturnType<typeof createDocxXmlParser>,
  {
    maxBytes = MAX_AUXILIARY_XML_BYTES,
    onChunk,
    signal,
  }: {
    maxBytes?: number;
    onChunk?: (bytesRead: number) => Promise<void>;
    signal?: AbortSignal;
  } = {}
) {
  return readZipXml(entry, parser, { format: 'DOCX', maxBytes, onChunk, signal });
}
