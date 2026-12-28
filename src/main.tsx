import '@/components/parserPrompts';
import { render } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { registerSW } from 'virtual:pwa-register';
import { getPreferredLocale, initializeI18n, watchLanguageChanges } from './i18n';
import { App } from './App';
import { observeUpdate, type UpdateState } from './pwa/observeUpdate';
import { createUpdateDialog } from './pwa/updateDialog';
import './styles/tokens.css';
import './styles/app.css';

function Root({ showUpdate }: { showUpdate: (state: UpdateState) => void }) {
  const [needRefresh, setNeedRefresh] = useState(false);
  const [updateSW, setUpdateSW] = useState<((reloadPage?: boolean) => Promise<void>) | null>(null);

  useEffect(() => {
    let active = true;
    let reloadRequested = false;
    let stopObserving: (() => void) | undefined;
    const reload = () => {
      if (reloadRequested) return;
      reloadRequested = true;
      window.location.reload();
    };
    const update = registerSW({
      immediate: true,
      onNeedReload: reload,
      onNeedRefresh() {
        setNeedRefresh(true);
      },
      onRegisteredSW(_url, registration) {
        if (active && registration) {
          stopObserving = observeUpdate(registration, navigator.serviceWorker, showUpdate, reload);
        }
      },
    });
    setUpdateSW(() => update);
    return () => {
      active = false;
      stopObserving?.();
    };
  }, [showUpdate]);

  return (
    <App
      needRefresh={needRefresh}
      onReloadPwa={() => {
        void updateSW?.(true);
      }}
    />
  );
}

// MSAL may return to the registered SPA URL in a hidden iframe during silent renewal.
// Leave the OAuth response intact for the parent window to consume.
const silentOAuthFrame =
  window.self !== window.top &&
  [window.location.hash.slice(1), window.location.search].some((value) => {
    const params = new URLSearchParams(value);
    return params.has('state') && (params.has('code') || params.has('error'));
  });
const container = document.getElementById('app');
if (container && !silentOAuthFrame) {
  void startApp(container);
}

async function startApp(container: HTMLElement) {
  let disposed = false;
  const stopWatching = watchLanguageChanges();
  import.meta.hot?.dispose(() => {
    disposed = true;
    stopWatching();
  });
  const ready = await initializeI18n();
  if (disposed) return;
  if (!ready) {
    stopWatching();
    const locale = getPreferredLocale();
    document.documentElement.lang = locale;
    const russian = locale === 'ru';
    render(
      <p role="alert">
        {russian ? 'Не удалось загрузить язык приложения.' : 'Could not load the app language.'}{' '}
        <button onClick={() => window.location.reload()}>
          {russian ? 'Перезагрузить' : 'Reload'}
        </button>
      </p>,
      container
    );
    return;
  }
  const updateDialog = createUpdateDialog(container);
  import.meta.hot?.dispose(updateDialog.dispose);
  render(<Root showUpdate={updateDialog.show} />, container);
}
