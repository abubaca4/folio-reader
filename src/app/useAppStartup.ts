import { useEffect } from 'preact/hooks';
import type { t as translate } from '@/i18n';
import {
  type AppViewRoute,
  replaceStartupReaderUrl,
  resolveStartupRoute,
} from '@/router/hashRouter';
import { type ConnectionStore, getConnectionStore, listBooks, loadSyncedSettings } from '@/storage';
import { type CloudSyncEngine, configureCloudSyncEngine } from '@/sync';
import { isStandaloneDisplayMode } from './useReaderChrome';

type OAuthOutcome = Awaited<ReturnType<ConnectionStore['completeOAuthRedirectCallback']>>;

function oneDriveNotice(error: string | undefined, t: typeof translate): string {
  switch (error) {
    case undefined:
    case '':
      return t('library.onedriveConnected');
    case 'account_mismatch':
      return t('library.onedriveAccountMismatch');
    case 'write_not_granted':
      return t('library.onedriveWriteNotGranted');
    default: {
      const code = /^AADSTS\d+$/.test(error) ? ` (${error})` : '';
      return t('library.onedriveLoginFailed', { code });
    }
  }
}

function syncAfterOAuth(
  oauthOutcome: OAuthOutcome,
  store: ConnectionStore,
  engine: CloudSyncEngine,
  setCloudConfigNotice: (notice: string) => void,
  t: typeof translate
) {
  if (oauthOutcome.providerType === 'onedrive') {
    setCloudConfigNotice(oneDriveNotice(oauthOutcome.error, t));
    if (store.getActiveSyncProvider()) void engine.syncIfStale(20_000);
    return;
  }
  if (oauthOutcome.providerType === 'dropbox' && oauthOutcome.error === 'account_mismatch') {
    setCloudConfigNotice(t('library.dropboxAccountMismatch'));
    return;
  }
  if (oauthOutcome.handled && !oauthOutcome.error) {
    if (oauthOutcome.appliedCloudConfigSubfolder) {
      setCloudConfigNotice(
        t('library.cloudConfigApplied', { folder: oauthOutcome.appliedCloudConfigSubfolder })
      );
    }
    void engine.syncNow({ forcePull: true, fullPush: true });
    return;
  }
  if (store.getActiveSyncProvider()) void engine.syncIfStale(20_000);
  else void engine.flushIfDirty();
}

async function restoreStartupReader(
  isActive: () => boolean,
  setRoute: (route: AppViewRoute) => void,
  setIsReaderFullscreen: (fullscreen: boolean) => void
) {
  if (!isStandaloneDisplayMode()) return;
  const initialHash = window.location.hash;
  if (initialHash.replace(/^#\/?/, '').trim()) return;

  const startupRoute = await resolveStartupRoute(initialHash, async () => {
    const books = await listBooks();
    return books.find((book) => !book.cachedWithoutReading)?.pathHash;
  });
  if (!isActive() || window.location.hash.replace(/^#\/?/, '').trim()) return;
  setRoute({ ...startupRoute, automaticResume: true });
  if (startupRoute.name === 'reader') {
    setIsReaderFullscreen(false);
    replaceStartupReaderUrl(startupRoute);
  }
}

export function useAppStartup(
  t: typeof translate,
  setRoute: (route: AppViewRoute) => void,
  setIsReaderFullscreen: (fullscreen: boolean) => void,
  setCloudConfigNotice: (notice: string) => void
) {
  useEffect(() => {
    if (typeof window === 'undefined') return;
    let active = true;

    const store = getConnectionStore();
    const engine = configureCloudSyncEngine({
      getSyncProvider: () => store.getActiveSyncProvider(),
      getActiveSyncSourceId: () => store.getActiveSyncSourceId(),
      getBookSourceProviders: () => store.getBookSourceProviders(),
      onSyncedSettingsApplied: (synced) =>
        store.applyMetadataCatalogFlags(synced.metadataCatalogSources),
    });
    const stopLifecycle = engine.startLifecycleListeners();

    void (async () => {
      await store.waitForHydration();
      if (!active) return;

      // Handle OAuth 2.0 PKCE redirects before restoring the initial route.
      const oauthOutcome = await store.completeOAuthRedirectCallback();
      if (!active) return;

      // Re-apply metadata-catalog enable flags already present in synced
      // settings (e.g. a connection created after the last settings pull).
      store.applyMetadataCatalogFlags(loadSyncedSettings().metadataCatalogSources);
      if (!active) return;

      syncAfterOAuth(oauthOutcome, store, engine, setCloudConfigNotice, t);
      if (oauthOutcome.handled) {
        // replaceState cleans the callback URL without firing hashchange.
        window.dispatchEvent(new HashChangeEvent('hashchange'));
        return;
      }
      await restoreStartupReader(() => active, setRoute, setIsReaderFullscreen);
    })();

    return () => {
      active = false;
      stopLifecycle();
    };
  }, [t, setRoute, setIsReaderFullscreen, setCloudConfigNotice]);
}
