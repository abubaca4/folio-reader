import type { BookFormat } from '@/types/book';
import { diagnosticExtensions } from '../signatures/extensions';

interface Descriptor {
  extensions: readonly string[];
  archiveMember: boolean;
  dedicatedWorker: boolean;
}

export const formats = {
  fb2: { extensions: ['.fb2'], archiveMember: true, dedicatedWorker: false },
  fb3: { extensions: ['.fb3'], archiveMember: false, dedicatedWorker: false },
  epub: { extensions: ['.epub'], archiveMember: true, dedicatedWorker: false },
  txt: { extensions: ['.txt'], archiveMember: true, dedicatedWorker: false },
  md: { extensions: ['.md', '.markdown'], archiveMember: false, dedicatedWorker: false },
  docx: { extensions: ['.docx'], archiveMember: false, dedicatedWorker: false },
  doc: { extensions: ['.doc'], archiveMember: false, dedicatedWorker: false },
  rtf: { extensions: ['.rtf'], archiveMember: false, dedicatedWorker: false },
  pdf: { extensions: ['.pdf'], archiveMember: false, dedicatedWorker: true },
  djvu: { extensions: ['.djvu', '.djv'], archiveMember: false, dedicatedWorker: true },
} as const satisfies Record<BookFormat, Descriptor>;

const suffixes = new Map<string, BookFormat>();
for (const format of Object.keys(formats) as BookFormat[]) {
  for (const extension of formats[format].extensions) suffixes.set(extension, format);
}

export const bookExtensions = [...suffixes.keys(), '.zip', '.fb2.zip'] as const;
export const bookAccept = bookExtensions.join(',');
export const bookOpenAccept = [...new Set([...bookExtensions, ...diagnosticExtensions])].join(',');

export function inferBookFormatFromFileName(name: string): BookFormat | undefined {
  const lower = name.toLowerCase();
  if (lower.endsWith('.fb2.zip')) return 'fb2';
  return suffixes.get(lower.slice(lower.lastIndexOf('.')));
}

export function archiveMemberFormat(name: string) {
  const format = suffixes.get(name.slice(name.lastIndexOf('.')).toLowerCase());
  return format && formats[format].archiveMember ? format : undefined;
}

export function usesDedicatedWorker(name: string) {
  const format = inferBookFormatFromFileName(name);
  return format !== undefined && formats[format].dedicatedWorker;
}
