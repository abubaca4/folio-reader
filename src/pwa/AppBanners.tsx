import { useI18n } from '@/i18n';

export function AppBanners({
  showUpdate,
  onReloadPwa,
}: {
  showUpdate: boolean;
  onReloadPwa?: () => void;
}) {
  const { languageLoadFailed, t } = useI18n();
  return (
    <>
      {showUpdate && (
        <div class="pwa-banner" role="status">
          <span>{t('pwa.updateAvailable')}</span>
          <button type="button" class="nav-btn" onClick={onReloadPwa}>
            {t('pwa.reload')}
          </button>
        </div>
      )}
      {languageLoadFailed && (
        <div class="pwa-banner" role="status" data-testid="language-load-notice">
          <span>{t('settings.languageLoadFailed')}</span>
          <button type="button" class="nav-btn" onClick={() => window.location.reload()}>
            {t('pwa.reload')}
          </button>
        </div>
      )}
    </>
  );
}
