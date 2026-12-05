import { render } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { registerSW } from 'virtual:pwa-register';
import { syncDocumentLanguage } from './i18n';
import { App } from './App';
import './styles/tokens.css';
import './styles/app.css';

syncDocumentLanguage();

function Root() {
  const [offlineReady, setOfflineReady] = useState(false);
  const [needRefresh, setNeedRefresh] = useState(false);
  const [updateSW, setUpdateSW] = useState<((reloadPage?: boolean) => Promise<void>) | null>(null);

  useEffect(() => {
    const update = registerSW({
      immediate: true,
      onOfflineReady() {
        setOfflineReady(true);
      },
      onNeedRefresh() {
        setNeedRefresh(true);
      },
    });
    setUpdateSW(() => update);
  }, []);

  return (
    <App
      offlineReady={offlineReady}
      needRefresh={needRefresh}
      onReloadPwa={() => {
        void updateSW?.(true);
      }}
    />
  );
}

const container = document.getElementById('app');
if (container) {
  render(<Root />, container);
}
