import { BlobReader, type CreateReadableOptions, type FileEntry, Reader } from '@zip.js/zip.js';
import { withZipReader } from '../archive/zipReader';
import { normalizeExternalImageUrl } from '../core/externalImages';
import { readFb3Description } from './description';
import { markFb3Image } from './images';
import {
  createPartLookup,
  FB3_REL,
  readFb3Relationships,
  readFb3Types,
  relationshipPath,
  resolvePartPath,
  THUMBNAIL_REL,
} from './parts';

export { readFb3Image } from './images';

const MAX_FB3_ENTRIES = 16_384;
const MAX_INDEX_BYTES = 16 * 1024 * 1024;
const DESCRIPTION_TYPE = 'application/fb3-description+xml';
const BODY_TYPE = 'application/fb3-body+xml';

class Fb3ZipReader extends Reader<Reader<unknown>> {
  constructor(
    private readonly reader: Reader<unknown>,
    private readonly signal?: AbortSignal
  ) {
    super(reader);
    this.size = reader.size;
  }

  override readUint8Array(index: number, length: number) {
    this.signal?.throwIfAborted();
    // zip.js requests the central directory as one byte range before yielding entries.
    if (length > MAX_INDEX_BYTES) throw new Error('FB3 ZIP index exceeds the size limit');
    return this.reader.readUint8Array(index, length);
  }

  override createReadable(options?: CreateReadableOptions) {
    return this.reader.createReadable(options);
  }
}

export function withFb3Entries<T>(
  source: Blob | Reader<unknown>,
  read: (entries: FileEntry[]) => Promise<T>,
  signal?: AbortSignal
) {
  const reader = new Fb3ZipReader(
    'readUint8Array' in source ? source : new BlobReader(source),
    signal
  );
  return withZipReader(reader, async (zip) => {
    const entries: FileEntry[] = [];
    let count = 0;
    for await (const entry of zip.getEntriesGenerator()) {
      signal?.throwIfAborted();
      if (++count > MAX_FB3_ENTRIES) throw new Error('FB3 package contains too many entries');
      if (!entry.directory) entries.push(entry);
    }
    return read(entries);
  });
}

async function locateFb3Parts(entries: FileEntry[], signal?: AbortSignal) {
  signal?.throwIfAborted();
  const find = createPartLookup(entries);
  const root = await readFb3Relationships(find('_rels/.rels'), undefined, signal);
  const types = await readFb3Types(find('[content_types].xml'), signal);

  const declared = (type: string) => {
    for (const [path, contentType] of types.overrides) {
      if (contentType !== type) continue;
      const entry = find(path);
      if (entry) return entry;
    }
    return undefined;
  };
  const description =
    find(
      [...root.values()].find((item) => !item.external && item.type === `${FB3_REL}Book`)?.target
    ) ??
    declared(DESCRIPTION_TYPE) ??
    find('fb3/description.xml');
  if (!description) throw new Error('FB3 description part is missing');
  const rels = await readFb3Relationships(find(relationshipPath(description)), description, signal);
  const body =
    find(
      [...rels.values()].find((item) => !item.external && item.type === `${FB3_REL}body`)?.target
    ) ??
    declared(BODY_TYPE) ??
    find('fb3/body.xml');
  if (!body) throw new Error('FB3 body part is missing');
  return { body, description, find, root, types };
}

export async function readFb3Header(entries: FileEntry[], fileName: string) {
  const { description } = await locateFb3Parts(entries);
  return readFb3Description(description, fileName);
}

export async function readFb3Package(entries: FileEntry[], fileName: string, signal?: AbortSignal) {
  const { body, description, find, root, types } = await locateFb3Parts(entries, signal);
  const metadata = await readFb3Description(description, fileName, signal);
  const relationships = await readFb3Relationships(find(relationshipPath(body)), body, signal);
  const images = new Map<string, FileEntry | string>();
  const imagePart = (target: string) => {
    const entry = find(target);
    if (!entry) return undefined;
    const path = resolvePartPath(entry.filename)!.toLowerCase();
    const mime = types.overrides.get(path) ?? types.defaults.get(path.split('.').pop()!);
    return markFb3Image(entry, mime);
  };
  let cover: FileEntry | undefined;
  for (const { type, target, external } of root.values()) {
    if (!external && (type === THUMBNAIL_REL || type === `${FB3_REL}cover`))
      cover ??= imagePart(target);
  }
  for (const [id, { type, target, external }] of relationships) {
    if (type !== `${FB3_REL}image`) continue;
    const image = external ? normalizeExternalImageUrl(target) : imagePart(target);
    if (!image) continue;
    images.set(id, image);
    if (typeof image !== 'string' && /(?:^|\/)cover\.(?:png|jpe?g|gif|webp|svg)$/i.test(target))
      cover ??= image;
  }
  return { body, metadata, cover, image: (src: string) => images.get(src.trim()) };
}
