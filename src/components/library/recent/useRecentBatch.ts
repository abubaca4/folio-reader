import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { type UnifiedHistoryItem } from '@/components/library/recentHistory';
import type { BookSourceProvider } from '@/storage/providers';

const RECENT_RENDER_BATCH_SIZE = 40;

export function useRecentBatch(
  historyItems: UnifiedHistoryItem[],
  activeCloudProvider: BookSourceProvider | null
) {
  const [visibleCount, setVisibleCount] = useState(RECENT_RENDER_BATCH_SIZE);
  const loadMoreSentinelRef = useRef<HTMLDivElement>(null);
  const { pinnedHistoryCount, orderedHistoryItems } = useMemo(() => {
    const pinned: UnifiedHistoryItem[] = [];
    const other: UnifiedHistoryItem[] = [];
    for (const item of historyItems) {
      (item.isPinned ? pinned : other).push(item);
    }
    return {
      pinnedHistoryCount: pinned.length,
      orderedHistoryItems: pinned.length > 0 ? [...pinned, ...other] : historyItems,
    };
  }, [historyItems]);
  const visibleHistoryItems = orderedHistoryItems.slice(0, visibleCount);
  const hasMoreHistoryItems = visibleCount < historyItems.length;

  useEffect(() => {
    setVisibleCount((prev) =>
      Math.max(
        RECENT_RENDER_BATCH_SIZE,
        Math.min(prev, historyItems.length || RECENT_RENDER_BATCH_SIZE)
      )
    );
  }, [historyItems.length]);

  useEffect(() => {
    if (activeCloudProvider || !hasMoreHistoryItems) return;
    const el = loadMoreSentinelRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisibleCount((prev) => Math.min(historyItems.length, prev + RECENT_RENDER_BATCH_SIZE));
        }
      },
      { rootMargin: '200px 0px' }
    );
    observer.observe(el);
    return () => {
      observer.disconnect();
    };
  }, [activeCloudProvider, hasMoreHistoryItems, historyItems.length]);
  return { visibleHistoryItems, pinnedHistoryCount, hasMoreHistoryItems, loadMoreSentinelRef };
}
