// Both parser revisions use this storage boundary. Map writes keep the exact
// records and Blobs emitted by the parsers, including DOCX's chapter rewrites.
export function createRecords() {
  return {
    metadata: new Map(),
    chapters: new Map(),
    notes: new Map(),
    assets: new Map(),
  };
}

let records;

export function setRecords(next) {
  if (next && records) throw new Error('Parser samples must run sequentially');
  records = next;
}

export async function putBookMetadata(record) {
  records.metadata.set(record.pathHash, record);
}

export async function getBookMetadata(pathHash) {
  return records.metadata.get(pathHash);
}

export async function putChaptersBatch(chapters) {
  for (const record of chapters) records.chapters.set(record.chapterIndex, record);
}

export async function getChapter(pathHash, chapterIndex) {
  const chapter = records.chapters.get(chapterIndex);
  return chapter?.pathHash === pathHash ? chapter : undefined;
}

export async function putFootnotesBatch(notes) {
  for (const record of notes) records.notes.set(record.noteId, record);
}

export async function putAssetsBatch(assets) {
  for (const record of assets) records.assets.set(record.assetId, record);
}

export async function getAsset(pathHash, assetId) {
  const asset = records.assets.get(assetId);
  return asset?.pathHash === pathHash ? asset : undefined;
}

export function getFolioDB() {
  throw new Error('Parser sample attempted to open IndexedDB');
}

export function getPlatform() {
  throw new Error('Parser sample attempted to access the platform file store');
}
