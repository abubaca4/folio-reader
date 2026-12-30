import type { EncodingSample } from '@/parsers/core/prompts';
import { render } from 'preact';
import { useState } from 'preact/hooks';
import { t } from '@/i18n';
import { isSupportedTextEncoding, TEXT_ENCODING_LABELS } from '@/parsers/core/textEncodingLabels';
import { createPromptDialog } from './prompts/createPromptDialog';

const labels = TEXT_ENCODING_LABELS.filter(isSupportedTextEncoding);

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
    const dialog = createPromptDialog('encoding-title');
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
