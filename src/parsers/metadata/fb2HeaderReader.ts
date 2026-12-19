import { createXmlDecoder, XML_PROLOG_BYTES } from '../xml/encoding';
import { createFb2MetadataParser } from './fb2Metadata';

export const FB2_HEADER_MAX_BYTES = 512 * 1024;

export function createFb2HeaderReader(size: number, fileName: string) {
  const metadata = createFb2MetadataParser(fileName);
  const capacity = Math.min(size, FB2_HEADER_MAX_BYTES);
  const probe = new Uint8Array(Math.min(capacity, XML_PROLOG_BYTES));
  let decoder: TextDecoder | undefined;
  let used = 0;

  function decodeProbe() {
    decoder = createXmlDecoder(probe.subarray(0, used));
    metadata.parser.write(decoder.decode(probe.subarray(0, used), { stream: true }));
    return decoder;
  }

  return {
    write(bytes: Uint8Array) {
      let next = bytes.subarray(0, capacity - used);
      if (!decoder) {
        const prefix = next.subarray(0, probe.length - used);
        probe.set(prefix, used);
        used += prefix.length;
        if (used < probe.length) return false;
        decodeProbe();
        next = next.subarray(prefix.length);
      }
      used += next.length;
      if (next.length && !metadata.done) {
        metadata.parser.write(decoder!.decode(next, { stream: true }));
      }
      return metadata.done || used === capacity;
    },
    result() {
      if (!metadata.done) {
        metadata.parser.write((decoder ?? decodeProbe()).decode()).close();
      }
      return metadata.result();
    },
  };
}
