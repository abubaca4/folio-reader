import type { BookStateRecord } from '@/types/book';

export type SyncConflictResolution =
  | { outcome: 'local-silent'; winner: BookStateRecord }
  | { outcome: 'remote-silent'; winner: BookStateRecord }
  | { outcome: 'conflict'; local: BookStateRecord; remote: BookStateRecord };

/**
 * 3-way state conflict resolution using the session's initial base timestamp:
 * - Remote has no newer updates than session base -> keep local silently.
 * - Remote is newer and user has NOT moved locally -> adopt remote silently.
 * - Remote is newer and user HAS moved locally -> surface interactive conflict.
 */
export function resolveStateConflict(
  sessionBaseUpdatedAt: number,
  localState: BookStateRecord,
  remoteState: BookStateRecord
): SyncConflictResolution {
  if (remoteState.updatedAt <= sessionBaseUpdatedAt) {
    return { outcome: 'local-silent', winner: localState };
  }
  if (localState.updatedAt <= sessionBaseUpdatedAt) {
    return { outcome: 'remote-silent', winner: remoteState };
  }
  return { outcome: 'conflict', local: localState, remote: remoteState };
}
