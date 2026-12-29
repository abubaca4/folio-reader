import { CloudIcon, DropboxIcon, LocalFileIcon, WebDavServerIcon } from '@/components/icons';
import { useI18n } from '@/i18n';
import { useCloudConnections } from '@/storage';

export function QuickSources({
  connections,
  onCloudSource,
  onDevice,
}: {
  connections: ReturnType<typeof useCloudConnections>[0]['connections'];
  onCloudSource: (sourceId: string) => void;
  onDevice: () => void;
}) {
  const { t } = useI18n();
  return (
    <div
      class="quick-sources-strip"
      role="navigation"
      aria-label={t('library.quickSourcesAria')}
      data-testid="quick-sources-strip"
    >
      {connections
        .filter((c) => c.enabled)
        .map((conn) => (
          <button
            key={conn.sourceId}
            type="button"
            class="quick-source-chip"
            data-testid={`quick-source-${conn.sourceId}`}
            onClick={() => onCloudSource(conn.sourceId)}
          >
            {conn.providerType === 'dropbox' ? (
              <DropboxIcon className="ui-icon" />
            ) : conn.providerType === 'webdav' ? (
              <WebDavServerIcon className="ui-icon" />
            ) : (
              <CloudIcon className="ui-icon" />
            )}
            <span>{conn.displayName}</span>
          </button>
        ))}
      <button
        type="button"
        class="quick-source-chip"
        data-testid="quick-source-local"
        onClick={onDevice}
      >
        <LocalFileIcon className="ui-icon" />
        <span>{t('library.quickSourceDevice')}</span>
      </button>
    </div>
  );
}
