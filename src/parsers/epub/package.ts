import { normalizeBookLanguage } from '@/utils/bookLanguage';
import { readEntryText, type EpubEntryLookup } from '../archive/epubEntries';
import { decodeArchivePath, resolvePosixPath, stripArchiveRoot } from '../archive/paths';
import { isExternalImageReference } from '../core/externalImages';
import { xmlLocalName, type XmlAttributes } from '../xml/attributes';
import { SimpleXmlWalker } from './xml';

type MetadataTag = 'title' | 'creator' | 'language' | 'date' | 'subject' | 'description' | 'meta';

interface PackageMetadata {
  title?: string;
  authors: string[];
  language?: string;
  year?: string;
  series?: string;
  genres: string[];
  annotation?: string;
}

interface ManifestItem {
  id: string;
  path: string;
  mediaType: string;
  properties: string[];
}

class PackageDocument {
  readonly metadata: PackageMetadata = {
    authors: [],
    language: undefined,
    year: undefined,
    series: undefined,
    genres: [],
    annotation: undefined,
  };
  readonly manifest = new Map<string, ManifestItem>();
  readonly spineIds: string[] = [];
  spineTocId?: string;
  coverId?: string;
  private capture?: { tag: MetadataTag; text: string };

  constructor(private readonly opfPath: string) {}

  private open(name: string, attrs: XmlAttributes) {
    const local = xmlLocalName(name);
    switch (local) {
      case 'item':
        this.addManifestItem(attrs);
        break;
      case 'spine':
        this.spineTocId = attrs.toc;
        break;
      case 'itemref':
        if (attrs.idref && attrs.linear !== 'no') this.spineIds.push(attrs.idref);
        break;
      case 'meta':
        if (attrs.name === 'cover' && attrs.content) this.coverId = attrs.content;
        if (attrs.property === 'belongs-to-collection') this.capture = { tag: 'meta', text: '' };
        break;
      default:
        this.openMetadata(local);
    }
  }

  private openMetadata(name: string) {
    switch (name) {
      case 'title':
      case 'creator':
      case 'language':
      case 'date':
      case 'subject':
      case 'description':
        this.capture = { tag: name, text: '' };
        break;
    }
  }

  private addManifestItem(attrs: XmlAttributes) {
    const { id, href } = attrs;
    if (!id || !href || isExternalImageReference(href)) return;
    this.manifest.set(id, {
      id,
      path: resolvePosixPath(this.opfPath, decodeArchivePath(href)),
      mediaType: attrs['media-type'] ?? '',
      properties: (attrs.properties ?? '').split(/\s+/),
    });
  }

  private close(name: string) {
    const capture = this.capture;
    if (!capture || capture.tag !== xmlLocalName(name)) return;
    this.capture = undefined;
    const value = capture.text.trim();
    if (value) this.setMetadata(capture.tag, value);
  }

  private setMetadata(tag: MetadataTag, value: string) {
    const metadata = this.metadata;
    switch (tag) {
      case 'title':
        metadata.title ??= value;
        break;
      case 'creator':
        metadata.authors.push(value);
        break;
      case 'language':
        metadata.language ??= normalizeBookLanguage(value);
        break;
      case 'date':
        metadata.year ??= value.slice(0, 10);
        break;
      case 'subject':
        metadata.genres.push(value);
        break;
      case 'description':
        metadata.annotation ??= value;
        break;
      case 'meta':
        metadata.series ??= value;
        break;
    }
  }

  parse(xml: string) {
    new SimpleXmlWalker(
      (name, attrs) => this.open(name, attrs),
      (text) => {
        if (this.capture) this.capture.text += text;
      },
      (name) => this.close(name)
    ).parse(xml);
  }
}

async function readOpfPath(findEntry: EpubEntryLookup) {
  const entry = findEntry('META-INF/container.xml');
  if (!entry) throw new Error('Invalid EPUB: missing META-INF/container.xml');
  const xml = await readEntryText(entry);
  const match = xml.match(/full-path\s*=\s*["']([^"']+)["']/i);
  if (!match?.[1]) {
    throw new Error('Invalid EPUB: META-INF/container.xml missing rootfile full-path');
  }
  return stripArchiveRoot(match[1]);
}

export async function readEpubPackage(findEntry: EpubEntryLookup, beforeOpf: () => void) {
  const opfPath = await readOpfPath(findEntry);
  const entry = findEntry(opfPath);
  if (!entry) throw new Error(`Invalid EPUB: missing OPF file at ${opfPath}`);
  beforeOpf();
  const xml = await readEntryText(entry);
  const book = new PackageDocument(opfPath);
  book.parse(xml);
  return {
    metadata: book.metadata,
    manifest: book.manifest,
    spineIds: book.spineIds,
    spineTocId: book.spineTocId,
    coverId: book.coverId,
    opfDir: opfPath.slice(0, Math.max(0, opfPath.lastIndexOf('/'))),
  };
}

export type EpubPackage = Awaited<ReturnType<typeof readEpubPackage>>;
