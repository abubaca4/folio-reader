import { useState } from 'preact/hooks';
import { type CloudFileEntry } from '@/storage/providers';

export type CloudViewMode = 'xlarge' | 'large' | 'medium' | 'small' | 'list' | 'details' | 'tiles';
export type CloudSortField = 'name' | 'mtime' | 'size';
export type CloudSortDirection = 'asc' | 'desc';

export interface CloudSortState {
  field: CloudSortField;
  dir: CloudSortDirection;
  foldersFirst: boolean;
}

const VIEW_MODE_STORAGE_KEY = 'folio-reader-cloud-view-mode-v1';
const SORT_PREF_STORAGE_KEY = 'folio-reader-cloud-sort-v1';
const CLOUD_MOBILE_BREAKPOINT_PX = 768;
const VALID_VIEW_MODES: ReadonlySet<CloudViewMode> = new Set([
  'xlarge',
  'large',
  'medium',
  'small',
  'list',
  'details',
  'tiles',
]);

/**
 * Natural collator fixed to 'en' locale with base sensitivity so numbers sort numerically
 * (Book 2 < Book 10), Latin A-Z sorts before Cyrillic А-Я regardless of UI locale,
 * and Cyrillic 'ё' stays alongside 'е'.
 */
const NATURAL_LATIN_FIRST_COLLATOR = new Intl.Collator('en', {
  numeric: true,
  sensitivity: 'base',
});

let memoryViewMode: CloudViewMode | null = null;
let memorySortPref: CloudSortState = { field: 'name', dir: 'asc', foldersFirst: true };

function getDefaultCloudViewMode(
  viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 1024
): CloudViewMode {
  return viewportWidth < CLOUD_MOBILE_BREAKPOINT_PX ? 'list' : 'details';
}

export function resetSavedCloudViewModeForTests(): void {
  memoryViewMode = null;
}

export function readSavedCloudViewMode(): CloudViewMode {
  try {
    if (typeof window !== 'undefined' && typeof window.localStorage?.getItem === 'function') {
      const raw = window.localStorage.getItem(VIEW_MODE_STORAGE_KEY);
      if (raw === 'icons') {
        memoryViewMode = 'large';
        return 'large';
      }
      if (raw && VALID_VIEW_MODES.has(raw as CloudViewMode)) {
        memoryViewMode = raw as CloudViewMode;
        return memoryViewMode;
      }
    }
  } catch {
    // Ignore storage access errors.
  }
  return memoryViewMode ?? getDefaultCloudViewMode();
}

function saveCloudViewMode(mode: CloudViewMode): void {
  memoryViewMode = mode;
  try {
    if (typeof window !== 'undefined' && typeof window.localStorage?.setItem === 'function') {
      window.localStorage.setItem(VIEW_MODE_STORAGE_KEY, mode);
    }
  } catch {
    // Ignore storage write errors.
  }
}

export function readSavedCloudSort(): CloudSortState {
  try {
    if (typeof window !== 'undefined' && typeof window.localStorage?.getItem === 'function') {
      const raw = window.localStorage.getItem(SORT_PREF_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<CloudSortState>;
        const field: CloudSortField =
          parsed.field === 'mtime' || parsed.field === 'size' ? parsed.field : 'name';
        const dir: CloudSortDirection = parsed.dir === 'desc' ? 'desc' : 'asc';
        const foldersFirst = typeof parsed.foldersFirst === 'boolean' ? parsed.foldersFirst : true;
        memorySortPref = { field, dir, foldersFirst };
        return memorySortPref;
      }
    }
  } catch {
    // Ignore storage access errors.
  }
  return { ...memorySortPref };
}

function saveCloudSort(sort: CloudSortState): void {
  memorySortPref = { ...sort };
  try {
    if (typeof window !== 'undefined' && typeof window.localStorage?.setItem === 'function') {
      window.localStorage.setItem(SORT_PREF_STORAGE_KEY, JSON.stringify(memorySortPref));
    }
  } catch {
    // Ignore storage write errors.
  }
}

export function sortCloudEntries(
  items: readonly CloudFileEntry[],
  field: CloudSortField,
  dir: CloudSortDirection,
  foldersFirst = true
): CloudFileEntry[] {
  const mult = dir === 'asc' ? 1 : -1;
  return [...items].sort((a, b) => {
    if (foldersFirst && a.isFolder !== b.isFolder) {
      return a.isFolder ? -1 : 1;
    }
    if (field === 'mtime') {
      const diff = (a.mtime || 0) - (b.mtime || 0);
      if (diff !== 0) return diff * mult;
    } else if (field === 'size') {
      const diff = (a.size || 0) - (b.size || 0);
      if (diff !== 0) return diff * mult;
    } else {
      const cmp = NATURAL_LATIN_FIRST_COLLATOR.compare(a.name, b.name);
      if (cmp !== 0) return cmp * mult;
    }
    return NATURAL_LATIN_FIRST_COLLATOR.compare(a.name, b.name);
  });
}
export function useCloudDisplayPreferences() {
  const [viewMode, setViewMode] = useState<CloudViewMode>(() => readSavedCloudViewMode());
  const [sortState, setSortState] = useState<CloudSortState>(() => readSavedCloudSort());
  const handleViewModeChange = (nextMode: CloudViewMode) => {
    setViewMode(nextMode);
    saveCloudViewMode(nextMode);
  };

  const handleSortFieldChange = (nextField: CloudSortField) => {
    const defaultDir: CloudSortDirection = nextField === 'name' ? 'asc' : 'desc';
    const nextSort: CloudSortState = {
      field: nextField,
      dir: defaultDir,
      foldersFirst: sortState.foldersFirst,
    };
    setSortState(nextSort);
    saveCloudSort(nextSort);
  };

  const toggleSortDirection = () => {
    const nextSort: CloudSortState = {
      field: sortState.field,
      dir: sortState.dir === 'asc' ? 'desc' : 'asc',
      foldersFirst: sortState.foldersFirst,
    };
    setSortState(nextSort);
    saveCloudSort(nextSort);
  };

  const toggleFoldersFirst = (checked: boolean) => {
    const nextSort: CloudSortState = {
      field: sortState.field,
      dir: sortState.dir,
      foldersFirst: checked,
    };
    setSortState(nextSort);
    saveCloudSort(nextSort);
  };

  const handleSortColumnClick = (field: CloudSortField) => {
    if (sortState.field === field) {
      toggleSortDirection();
    } else {
      handleSortFieldChange(field);
    }
  };

  return {
    viewMode,
    sortState,
    handleViewModeChange,
    handleSortFieldChange,
    toggleSortDirection,
    toggleFoldersFirst,
    handleSortColumnClick,
  };
}
