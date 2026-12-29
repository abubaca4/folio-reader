import { normalizeRelativePosixPath, type CloudFileEntry } from '@/storage/providers';
import { WebDavApiError } from './apiErrors';
import { decodePathname, normalizeEtag, parseSizeBytes, parseTimestampMs } from './metadata';

function xmlLocalName(el: Element): string {
  const raw = el.localName || el.tagName || '';
  const colonIdx = raw.indexOf(':');
  return (colonIdx >= 0 ? raw.slice(colonIdx + 1) : raw).toLowerCase();
}

function findDirectChildByLocalName(parent: Element, targetLocalName: string): Element | null {
  for (let i = 0; i < parent.childNodes.length; i++) {
    const node = parent.childNodes[i];
    if (node && node.nodeType === 1 && xmlLocalName(node as Element) === targetLocalName) {
      return node as Element;
    }
  }
  return null;
}

function findDirectChildrenByLocalName(parent: Element, targetLocalName: string): Element[] {
  const out: Element[] = [];
  for (let i = 0; i < parent.childNodes.length; i++) {
    const node = parent.childNodes[i];
    if (node && node.nodeType === 1 && xmlLocalName(node as Element) === targetLocalName) {
      out.push(node as Element);
    }
  }
  return out;
}

function findDescendantByLocalName(root: Element, targetLocalName: string): Element | null {
  for (let i = 0; i < root.childNodes.length; i++) {
    const node = root.childNodes[i];
    if (!node || node.nodeType !== 1) continue;
    const el = node as Element;
    if (xmlLocalName(el) === targetLocalName) return el;
    const nested = findDescendantByLocalName(el, targetLocalName);
    if (nested) return nested;
  }
  return null;
}

interface PropfindResponseOptions {
  xmlText: string;
  requestUrl: string;
  booksRootDecodedPath: string;
  queriedDecodedPath: string;
  skipQueriedSelf: boolean;
  requireResourceType?: boolean;
}

function responsePathname(respEl: Element, params: PropfindResponseOptions): string | null {
  const hrefEl =
    findDirectChildByLocalName(respEl, 'href') ?? findDescendantByLocalName(respEl, 'href');
  const rawHref = hrefEl?.textContent?.trim();
  if (!rawHref) {
    if (params.requireResourceType) {
      throw new WebDavApiError('WebDAV PROPFIND response is missing a resource URL', 0, 'UNKNOWN');
    }
    return null;
  }

  let hrefPathname = '';
  try {
    const resolved = new URL(rawHref, params.requestUrl);
    hrefPathname = decodePathname(resolved.pathname);
  } catch {
    hrefPathname = decodePathname(rawHref);
  }
  return hrefPathname;
}

function relativeResponsePath(
  hrefPathname: string,
  params: PropfindResponseOptions
): string | null {
  if (params.skipQueriedSelf && hrefPathname === params.queriedDecodedPath) return null;
  const rootPrefix = params.booksRootDecodedPath ? `${params.booksRootDecodedPath}/` : '/';
  const isBelowRoot =
    hrefPathname.startsWith(rootPrefix) ||
    (rootPrefix !== '/' && hrefPathname.toLowerCase().startsWith(rootPrefix.toLowerCase()));
  if (!isBelowRoot && hrefPathname !== params.booksRootDecodedPath) return null;
  const relativePath = normalizeRelativePosixPath(hrefPathname.slice(rootPrefix.length));
  return !relativePath && params.skipQueriedSelf ? null : relativePath;
}

function responseProperties(respEl: Element): Element[] {
  const propstats = findDirectChildrenByLocalName(respEl, 'propstat');
  const validProps: Element[] = [];
  if (propstats.length > 0) {
    for (const ps of propstats) {
      const statusEl = findDirectChildByLocalName(ps, 'status');
      const statusText = statusEl?.textContent?.trim() ?? '';
      if (statusText && !/\s2\d\d\b/.test(statusText)) {
        continue;
      }
      const propEl = findDirectChildByLocalName(ps, 'prop');
      if (propEl) validProps.push(propEl);
    }
  } else {
    const propEl = findDescendantByLocalName(respEl, 'prop');
    if (propEl) validProps.push(propEl);
  }
  return validProps;
}

function entryProperties(respEl: Element) {
  let isFolder = false;
  let hasResourceType = false;
  let size = 0;
  let mtime = 0;
  let eTag: string | undefined;

  for (const propEl of responseProperties(respEl)) {
    const resTypeEl = findDirectChildByLocalName(propEl, 'resourcetype');
    if (resTypeEl) {
      hasResourceType = true;
      if (findDirectChildByLocalName(resTypeEl, 'collection')) {
        isFolder = true;
      }
    }
    const contentTypeEl = findDirectChildByLocalName(propEl, 'getcontenttype');
    if (contentTypeEl?.textContent?.toLowerCase().includes('unix-directory')) {
      isFolder = true;
      hasResourceType = true;
    }
    const lenEl = findDirectChildByLocalName(propEl, 'getcontentlength');
    if (lenEl?.textContent) {
      size = parseSizeBytes(lenEl.textContent);
    }
    const modEl = findDirectChildByLocalName(propEl, 'getlastmodified');
    if (modEl?.textContent) {
      const parsedMs = parseTimestampMs(modEl.textContent);
      if (parsedMs > 0) mtime = parsedMs;
    }
    const etagEl = findDirectChildByLocalName(propEl, 'getetag');
    if (etagEl?.textContent) {
      eTag = normalizeEtag(etagEl.textContent);
    }
  }
  return { isFolder, hasResourceType, size, mtime, eTag };
}

function parseResponse(respEl: Element, params: PropfindResponseOptions): CloudFileEntry | null {
  const hrefPathname = responsePathname(respEl, params);
  if (hrefPathname === null) return null;
  const relativePath = relativeResponsePath(hrefPathname, params);
  if (relativePath === null) return null;
  const { isFolder, hasResourceType, size, mtime, eTag } = entryProperties(respEl);
  const responseStatus = findDirectChildByLocalName(respEl, 'status')?.textContent?.trim();
  if (
    params.requireResourceType &&
    (!hasResourceType || (responseStatus && !/\s2\d\d\b/.test(responseStatus)))
  ) {
    throw new WebDavApiError('WebDAV PROPFIND did not verify the resource type', 0, 'UNKNOWN');
  }
  const name = relativePath.split('/').pop() || relativePath || '/';
  return {
    id: hrefPathname || relativePath,
    name,
    relativePath,
    isFolder,
    size: isFolder ? 0 : size,
    mtime,
    eTag,
  };
}

export function parsePropfindXmlResponses(params: PropfindResponseOptions): CloudFileEntry[] {
  if (typeof DOMParser === 'undefined') {
    throw new WebDavApiError('DOMParser is unavailable for WebDAV PROPFIND parsing', 0, 'UNKNOWN');
  }
  const doc = new DOMParser().parseFromString(params.xmlText, 'text/xml');
  const root = doc.documentElement;
  if (
    !root ||
    xmlLocalName(root) !== 'multistatus' ||
    findDescendantByLocalName(root, 'parsererror')
  ) {
    throw new WebDavApiError('Invalid WebDAV PROPFIND response', 0, 'UNKNOWN');
  }
  const responses = findDirectChildrenByLocalName(root, 'response');

  const out: CloudFileEntry[] = [];
  for (const response of responses) {
    const entry = parseResponse(response, params);
    if (entry) out.push(entry);
  }
  return out;
}
