import type { EditionIdentity } from '@/storage/replacement/commit';
import type { ZipCodepage } from '@/types/book';
import type { ParseProgress } from '../core/contracts';

export interface IngestRequest {
  expectedEdition?: EditionIdentity;
  stageHash?: string;
  signal?: AbortSignal;
  opfsKey: string;
  relativePath: string;
  fileName: string;
  zipCodepage?: ZipCodepage;
  archiveEntryIndex?: number;
  cachedWithoutReading?: boolean;
  archiveInnerPath?: string;
  requireExactArchiveMember?: boolean;
  encodingPort?: MessagePort;
  pdfPassword?: string;
  pdfPasswordPort?: MessagePort;
  encodingAction?: 'edit' | 'refresh';
  requireSavedTextEncoding?: boolean;
  onProgress?: (progress: ParseProgress) => void;
}
