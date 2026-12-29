import { useState } from 'preact/hooks';
import { CloudIcon, DropboxIcon, WebDavServerIcon } from '@/components/icons';
import { type UnifiedHistoryItem } from '@/components/library/recentHistory';
import { useI18n } from '@/i18n';
import { useDismissibleOverlay } from '@/router/overlayHistory';
import type { BookSourceProvider } from '@/storage/providers';

export function formatBookLookupHint(item: Pick<UnifiedHistoryItem, 'title' | 'fileName'>): string {
  const title = item.title?.trim();
  const fileName = item.fileName?.trim();
  if (title && fileName && title.toLowerCase() !== fileName.toLowerCase()) {
    return `${title} (${fileName})`;
  }
  return title || fileName;
}

export function UncachedBookPromptModal({
  item,
  sources,
  onOpenFromDevice,
  onOpenFromCloudSource,
  onCancel,
}: {
  item: UnifiedHistoryItem;
  sources: BookSourceProvider[];
  onOpenFromDevice: () => void;
  onOpenFromCloudSource: (sourceId: string) => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const [showSources, setShowSources] = useState(false);
  useDismissibleOverlay(onCancel);

  return (
    <div
      class="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t('library.uncachedBookTitle')}
      data-testid="uncached-book-prompt-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) onCancel();
      }}
    >
      <div class="modal-dialog card confirm-modal-dialog">
        <div class="modal-header-row">
          <strong>{t('library.uncachedBookTitle')}</strong>
          <button type="button" class="nav-btn" aria-label={t('common.close')} onClick={onCancel}>
            ×
          </button>
        </div>
        <p class="confirm-dialog-message">
          {t('library.uncachedBookBody', {
            title: item.title,
            fileName: item.fileName,
            percent: item.percent,
          })}
        </p>
        <div
          class="confirm-dialog-actions"
          style={{ marginTop: '12px', flexWrap: 'wrap', gap: '8px' }}
        >
          <button type="button" class="nav-btn" onClick={onCancel}>
            {t('common.cancel')}
          </button>
          <button
            type="button"
            class="nav-btn"
            data-testid="uncached-open-cloud-btn"
            onClick={() => {
              if (sources.length === 1) {
                onOpenFromCloudSource(sources[0]!.sourceId);
              } else {
                setShowSources((v) => !v);
              }
            }}
          >
            {t('library.openFromCloud')}
          </button>
          <button
            type="button"
            class="primary-btn"
            data-testid="uncached-open-device-btn"
            onClick={onOpenFromDevice}
          >
            {t('library.openFromDevice')}
          </button>
        </div>
        {showSources && sources.length > 1 && (
          <CloudSourceButtons sources={sources} onOpenFromCloudSource={onOpenFromCloudSource} />
        )}
      </div>
    </div>
  );
}

function CloudSourceButtons({
  sources,
  onOpenFromCloudSource,
}: {
  sources: BookSourceProvider[];
  onOpenFromCloudSource: (sourceId: string) => void;
}) {
  const { t } = useI18n();
  return (
    <div
      class="drawer-nested-list"
      data-testid="uncached-cloud-source-list"
      style={{ marginTop: '10px' }}
    >
      <div class="muted" style={{ fontSize: '0.78rem', marginBottom: '4px' }}>
        {t('library.openFromCloudChooseSource')}
      </div>
      {sources.map((src) => (
        <button
          key={src.sourceId}
          type="button"
          class="nav-btn drawer-action-btn"
          data-testid={`uncached-pick-source-${src.sourceId}`}
          onClick={() => onOpenFromCloudSource(src.sourceId)}
        >
          {src.providerType === 'dropbox' ? (
            <DropboxIcon className="ui-icon" />
          ) : src.providerType === 'webdav' ? (
            <WebDavServerIcon className="ui-icon" />
          ) : (
            <CloudIcon className="ui-icon" />
          )}
          <span>{src.displayName}</span>
        </button>
      ))}
    </div>
  );
}
