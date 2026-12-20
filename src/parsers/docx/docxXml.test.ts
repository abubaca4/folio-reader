import type { FileEntry } from '@zip.js/zip.js';
import { expect, it, vi } from 'vitest';
import { createDocxXmlParser, readDocxXml } from './docxXml';

const encode = (text: string) => new TextEncoder().encode(text);

function xmlEntry(chunks: Uint8Array[], uncompressedSize: number) {
  const getData = vi.fn(async (stream: WritableStream<Uint8Array>) => {
    const writer = stream.getWriter();
    try {
      for (const chunk of chunks) await writer.write(chunk);
      await writer.close();
    } finally {
      writer.releaseLock();
    }
  });
  const entry = {
    filename: 'word/document.xml',
    uncompressedSize,
    getData,
  } as unknown as FileEntry;
  return { entry, getData };
}

it('waits for each 32 KiB feed and decodes a split UTF-8 code point', async () => {
  const text = 'a'.repeat(32 * 1024 - 5) + '\u{1f30a}' + 'b'.repeat(32 * 1024);
  const bytes = encode(`<a>${text}</a>`);
  const { entry } = xmlEntry([bytes], bytes.length);
  const parser = createDocxXmlParser();
  const write = vi.spyOn(parser, 'write');
  const onText = vi.fn();
  parser.on('text', onText);
  const feedOffsets: number[] = [];
  let resume!: () => void;
  let markFirstFeed!: () => void;
  const paused = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const firstFeed = new Promise<void>((resolve) => {
    markFirstFeed = resolve;
  });
  const parsing = readDocxXml(entry, parser, {
    async onChunk(offset) {
      feedOffsets.push(offset);
      markFirstFeed();
      await paused;
    },
  });
  await firstFeed;
  expect(write).toHaveBeenCalledOnce();
  resume();
  await parsing;
  expect(feedOffsets).toEqual([32 * 1024, 64 * 1024, bytes.length]);
  expect(onText).toHaveBeenCalledExactlyOnceWith(text);
});

it('detects a declared encoding across small ZIP writes', async () => {
  const head = encode('<?xml version="1.0" encoding="windows-1252"?><a>');
  const tail = new Uint8Array([0xe9, ...encode('</a>')]);
  const { entry } = xmlEntry(
    [head.subarray(0, 12), head.subarray(12), tail],
    head.length + tail.length
  );
  const parser = createDocxXmlParser();
  const onText = vi.fn();
  parser.on('text', onText);
  await readDocxXml(entry, parser);
  expect(onText).toHaveBeenCalledExactlyOnceWith('\u00e9');
});

it('rejects malformed UTF-8 and DOCTYPE declarations', async () => {
  const malformed = new Uint8Array([...encode('<a>'), 0xc3, ...encode('</a>')]);
  const doctype = encode('<!DOCTYPE a><a/>');
  await expect(
    readDocxXml(xmlEntry([malformed], malformed.length).entry, createDocxXmlParser())
  ).rejects.toBeInstanceOf(TypeError);
  await expect(
    readDocxXml(xmlEntry([doctype], doctype.length).entry, createDocxXmlParser())
  ).rejects.toThrow('DOCTYPE is unsupported in DOCX');
});

it('checks both declared and inflated XML sizes', async () => {
  const bytes = encode('<a/>');
  const overDeclared = xmlEntry([bytes], bytes.length + 1);
  const overInflated = xmlEntry([bytes, new Uint8Array([0x20])], bytes.length);
  const options = { maxBytes: bytes.length };
  await expect(readDocxXml(overDeclared.entry, createDocxXmlParser(), options)).rejects.toThrow(
    'DOCX XML part is too large'
  );
  expect(overDeclared.getData).not.toHaveBeenCalled();
  await expect(readDocxXml(overInflated.entry, createDocxXmlParser(), options)).rejects.toThrow(
    'DOCX XML part is too large'
  );
  expect(overInflated.getData).toHaveBeenCalledOnce();
  await expect(
    readDocxXml(xmlEntry([bytes], bytes.length).entry, createDocxXmlParser(), options)
  ).resolves.toBeUndefined();
});
