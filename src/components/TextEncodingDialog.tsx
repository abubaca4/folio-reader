import { render } from 'preact';
import { useState } from 'preact/hooks';
import { t } from '@/i18n';
import './TextEncodingDialog.css';

interface EncodingSample {
  fileName: string;
  sample: Uint8Array;
  detected: string;
  editing?: boolean;
}

const labels = [
  'utf-8',
  'utf-16le',
  'utf-16be',
  'windows-1251',
  'koi8-r',
  'koi8-u',
  'ibm866',
  'shift_jis',
  'euc-jp',
  'iso-2022-jp',
  'gb18030',
  'gbk',
  'big5',
  'euc-kr',
  'windows-1256',
  'windows-874',
  'windows-1250',
  'windows-1252',
  'windows-1253',
  'windows-1254',
  'windows-1255',
  'windows-1257',
  'windows-1258',
  'macintosh',
  'x-mac-cyrillic',
  'iso-8859-8-i',
  ...[2, 3, 4, 5, 6, 7, 8, 10, 13, 14, 15, 16].map((n) => 'iso-8859-' + n),
].filter((label) => {
  try {
    return new TextDecoder(label).encoding === label;
  } catch {
    return false;
  }
});

const normalize = (s: string) => s.toLowerCase().replace(/[-_ ]/g, '');

function EncodingPicker({
  fileName,
  detected,
  sample,
  editing,
  finish,
}: EncodingSample & {
  finish: (label?: string) => void;
}) {
  const [query, setQuery] = useState('');
  const [choice, setChoice] = useState(detected);
  const matches = [detected, ...labels.filter((label) => label !== detected)].filter((label) => {
    const alias = label.replace(/^(windows-|ibm)/, 'cp');
    return (
      normalize(label).includes(normalize(query)) || normalize(alias).includes(normalize(query))
    );
  });
  const preview = new TextDecoder(choice).decode(sample.subarray(0, 2048), { stream: true });
  return (
    <>
      <strong id="encoding-title">
        {t('encoding.title')} · {fileName}
      </strong>
      <span>
        {t(editing ? 'encoding.current' : 'encoding.detected', {
          encoding: detected.toUpperCase(),
        })}
      </span>
      <pre dir="auto">{preview}</pre>
      <input
        type="search"
        aria-label={t('encoding.search')}
        placeholder={t('encoding.search')}
        value={query}
        onInput={(event) => setQuery(event.currentTarget.value)}
      />
      <div class="encoding-list">
        {matches.length === 0 && t('encoding.empty')}
        {matches.map((label) => (
          <label key={label}>
            <input
              type="radio"
              name="encoding"
              checked={choice === label}
              value={label}
              onChange={() => setChoice(label)}
            />
            {label.toUpperCase()}
          </label>
        ))}
      </div>
      <footer>
        <button class="nav-btn" onClick={() => finish()}>
          {t('common.cancel')}
        </button>
        <button class="nav-btn active" data-testid="encoding-open" onClick={() => finish(choice)}>
          {t(editing ? 'library.save' : 'common.open')} · {choice.toUpperCase()}
        </button>
      </footer>
    </>
  );
}

export function promptTextEncoding(data: EncodingSample, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const dialog = document.createElement('dialog');
    dialog.className = 'encoding-dialog';
    dialog.setAttribute('aria-labelledby', 'encoding-title');
    const cancel = () => finish();
    function finish(label?: string) {
      window.removeEventListener('hashchange', cancel);
      signal?.removeEventListener('abort', cancel);
      dialog.close();
      render(null, dialog);
      dialog.remove();
      if (label) resolve(label);
      else reject(new DOMException('Cancelled', 'AbortError'));
    }
    if (signal?.aborted) return cancel();
    dialog.oncancel = cancel;
    window.addEventListener('hashchange', cancel);
    signal?.addEventListener('abort', cancel);
    document.body.append(dialog);
    render(<EncodingPicker {...data} finish={finish} />, dialog);
    dialog.showModal();
  });
}
