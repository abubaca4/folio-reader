let cachedBlobStructuredCloneSupport: boolean | null = null;

export function supportsBlobStructuredClone(): boolean {
  if (cachedBlobStructuredCloneSupport !== null) {
    return cachedBlobStructuredCloneSupport;
  }
  try {
    const cloned = structuredClone(new Blob([new Uint8Array([1])]));
    cachedBlobStructuredCloneSupport = typeof cloned?.size === 'number' && cloned.size === 1;
  } catch {
    cachedBlobStructuredCloneSupport = false;
  }
  return cachedBlobStructuredCloneSupport;
}

export function hydrateBlobRecord<
  Record extends { blob?: Blob; data?: ArrayBuffer; mimeType: string },
>(rec: Record | undefined): Record | undefined {
  if (!rec) return undefined;
  if (rec.data && (typeof rec.blob?.size !== 'number' || typeof rec.blob?.slice !== 'function')) {
    return { ...rec, blob: new Blob([rec.data], { type: rec.mimeType }) };
  }
  return rec;
}
