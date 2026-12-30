import type { FileEntry } from '@zip.js/zip.js';
import { SaxesParser } from 'saxes';
import { streamZipEntry } from '../archive/zipReader';
import { detectXmlEncoding, XML_PROLOG_BYTES } from './encoding';

const XML_CHUNK_BYTES = 32 * 1024;

export function createZipXmlParser(format: string): SaxesParser<{ xmlns: true }> {
  const parser = new SaxesParser({ xmlns: true, position: false });
  parser.on('doctype', () => {
    throw new Error(`DOCTYPE is unsupported in ${format}`);
  });
  return parser;
}

interface ZipXmlOptions {
  maxBytes: number;
  onChunk?: (bytesRead: number) => Promise<void>;
  signal?: AbortSignal;
  format: string;
}

export async function readZipXml(
  entry: FileEntry,
  parser: SaxesParser<{ xmlns: true }>,
  { maxBytes, onChunk, signal, format }: ZipXmlOptions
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
    tooLarge: `${format} XML part is too large: ${entry.filename}`,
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
