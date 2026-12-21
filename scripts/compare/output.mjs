import { createHash } from 'node:crypto';

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function canonical(_key, value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, value[key]])
    );
  }
  return value;
}

export function fingerprint(output) {
  return sha256(JSON.stringify(output, canonical));
}

function preview(value, start) {
  if (typeof value === 'string' && value.length > 180) {
    const offset = Math.max(0, start - 60);
    return { length: value.length, offset, excerpt: value.slice(offset, offset + 180) };
  }
  if (Array.isArray(value)) return { arrayLength: value.length };
  if (value && typeof value === 'object') return { keys: Object.keys(value).slice(0, 12) };
  return value ?? null;
}

function differenceOffset(old, current) {
  if (typeof old !== 'string' || typeof current !== 'string') return 0;
  let offset = 0;
  while (offset < Math.min(old.length, current.length) && old[offset] === current[offset]) offset++;
  return offset;
}

export function differences(old, current, limit = 6) {
  const result = [];
  function visit(before, after, path) {
    if (before === after || result.length >= limit) return;
    if (
      before &&
      after &&
      typeof before === 'object' &&
      typeof after === 'object' &&
      Array.isArray(before) === Array.isArray(after)
    ) {
      const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
      for (const key of keys) {
        if (result.length >= limit) break;
        visit(before[key], after[key], [...path, key]);
      }
      return;
    }
    const offset = differenceOffset(before, after);
    result.push({ path, old: preview(before, offset), new: preview(after, offset) });
  }
  visit(old, current, []);
  return result;
}

export function describe(output) {
  const members = (output.members ?? []).map(({ path, entryIndex, status, error, lazyErrors }) => ({
    path,
    entryIndex,
    status,
    error,
    lazyErrors,
  }));
  return {
    status: output.status,
    members,
    entries: output.entries,
    error: output.error,
    failedChecks: output.failedChecks,
    failed:
      output.status === 'error' ||
      members.some((member) => member.status === 'error' || member.lazyErrors?.length),
  };
}

export function errorDetails(error) {
  return { name: error.name, code: error.code, message: error.message };
}
