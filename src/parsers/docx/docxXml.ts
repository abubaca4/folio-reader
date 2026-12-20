import type { FileEntry } from '@zip.js/zip.js';
import { SaxesParser, type SaxesTagNS } from 'saxes';
import { streamZipEntry } from '../packages/zipReader';
import { detectXmlEncoding, XML_PROLOG_BYTES } from '../xml/encoding';

const XML_CHUNK_BYTES = 32 * 1024;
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

export function createDocxXmlParser(): SaxesParser<{ xmlns: true }> {
  const parser = new SaxesParser({ xmlns: true, position: false });
  parser.on('doctype', () => {
    throw new Error('DOCTYPE is unsupported in DOCX');
  });
  return parser;
}

interface DocxXmlOptions {
  maxBytes?: number;
  onChunk?: (bytesRead: number) => Promise<void>;
  signal?: AbortSignal;
}

export async function readDocxXml(
  entry: FileEntry,
  parser: SaxesParser<{ xmlns: true }>,
  { maxBytes = MAX_AUXILIARY_XML_BYTES, onChunk, signal }: DocxXmlOptions = {}
): Promise<void> {
  let decoder: TextDecoder | undefined;
  const prolog = new Uint8Array(XML_PROLOG_BYTES);
  let prologSize = 0;
  let bytesRead = 0;

  function startDecoding(bytes: Uint8Array) {
    decoder = new TextDecoder(detectXmlEncoding(bytes), { fatal: true });
  }

  async function feed(bytes: Uint8Array) {
    for (let start = 0; start < bytes.byteLength; start += XML_CHUNK_BYTES) {
      signal?.throwIfAborted();
      const chunk = bytes.subarray(start, start + XML_CHUNK_BYTES);
      parser.write(decoder!.decode(chunk, { stream: true }));
      bytesRead += chunk.byteLength;
      if (onChunk) await onChunk(bytesRead);
    }
  }

  await streamZipEntry(entry, {
    maxBytes,
    tooLarge: `DOCX XML part is too large: ${entry.filename}`,
    signal,
    async write(bytes) {
      if (decoder) return feed(bytes);
      if (!prologSize && bytes.byteLength >= XML_PROLOG_BYTES) {
        startDecoding(bytes);
        return feed(bytes);
      }
      const needed = Math.min(bytes.byteLength, XML_PROLOG_BYTES - prologSize);
      prolog.set(bytes.subarray(0, needed), prologSize);
      prologSize += needed;
      if (prologSize < XML_PROLOG_BYTES) return;
      startDecoding(prolog);
      await feed(prolog);
      await feed(bytes.subarray(needed));
    },
  });

  if (!decoder) {
    const head = prolog.subarray(0, prologSize);
    startDecoding(head);
    await feed(head);
  }
  signal?.throwIfAborted();
  parser.write(decoder?.decode() ?? '').close();
}
