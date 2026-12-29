import { type TranslationKey, useI18n } from '@/i18n';

type ShortcutKey =
  | '↑'
  | '↓'
  | '←'
  | '→'
  | 'PgUp'
  | 'PgDn'
  | 'Space'
  | 'Ctrl'
  | 'Cmd'
  | 'F'
  | 'T'
  | 'S'
  | 'Esc'
  | 'Alt'
  | 'Wheel';

type Shortcut = {
  action: TranslationKey;
  bindings: ShortcutKey[][];
  detail?: TranslationKey;
};

const KEYBOARD_SHORTCUTS: Shortcut[] = [
  { action: 'settings.shortcut.forward', bindings: [['→'], ['PgDn'], ['Space']] },
  { action: 'settings.shortcut.backward', bindings: [['←'], ['PgUp']] },
  {
    action: 'settings.shortcut.moveVertically',
    bindings: [['↑'], ['↓']],
    detail: 'settings.shortcut.verticalDetail',
  },
  {
    action: 'settings.shortcut.search',
    bindings: [
      ['Ctrl', 'F'],
      ['Cmd', 'F'],
    ],
    detail: 'settings.shortcut.searchDetail',
  },
  {
    action: 'settings.shortcut.contents',
    bindings: [['T']],
    detail: 'settings.shortcut.contentsDetail',
  },
  { action: 'settings.shortcut.fullscreen', bindings: [['F']] },
  { action: 'settings.shortcut.sync', bindings: [['S']] },
  { action: 'settings.shortcut.close', bindings: [['Esc']] },
];

const WHEEL_SHORTCUTS: Shortcut[] = [
  {
    action: 'settings.shortcut.wheelNavigation',
    bindings: [['Wheel']],
    detail: 'settings.shortcut.wheelNavigationDetail',
  },
  {
    action: 'settings.shortcut.stepLine',
    bindings: [['Alt', 'Wheel']],
    detail: 'settings.shortcut.stepLineDetail',
  },
  {
    action: 'settings.shortcut.fontSize',
    bindings: [['Ctrl', 'Wheel']],
    detail: 'settings.shortcut.fontSizeDetail',
  },
  {
    action: 'settings.shortcut.pageZoom',
    bindings: [
      ['Ctrl', 'Wheel'],
      ['Cmd', 'Wheel'],
    ],
    detail: 'settings.shortcut.pageZoomDetail',
  },
];

export function ShortcutsSection({ mobile }: { mobile: boolean }) {
  const { t } = useI18n();
  const Heading = mobile ? 'h2' : 'h3';
  return (
    <section
      class="card settings-shortcuts"
      aria-labelledby="settings-panel-heading"
      data-testid="settings-shortcuts"
    >
      <Heading>{t('settings.shortcut.keyboard')}</Heading>
      <ShortcutList shortcuts={KEYBOARD_SHORTCUTS} />
      <Heading>{t('settings.shortcut.mouseWheel')}</Heading>
      <ShortcutList shortcuts={WHEEL_SHORTCUTS} />
    </section>
  );
}

function ShortcutList({ shortcuts }: { shortcuts: Shortcut[] }) {
  const { t } = useI18n();
  return (
    <dl class="settings-shortcut-list">
      {shortcuts.map(({ action, bindings, detail }) => (
        <div class="settings-shortcut-row" key={action}>
          <dt>
            {t(action)}
            {detail && <small>{t(detail)}</small>}
          </dt>
          <dd class="settings-shortcut-bindings">
            {bindings.map((binding) => (
              <span class="settings-shortcut-binding" key={binding.join('+')}>
                {binding.map((key, index) => (
                  <span key={key}>
                    {index > 0 && ' + '}
                    {key === 'Wheel' ? (
                      t('settings.shortcut.wheel')
                    ) : (
                      <kbd>{key === 'Space' ? t('settings.shortcut.space') : key}</kbd>
                    )}
                  </span>
                ))}
              </span>
            ))}
          </dd>
        </div>
      ))}
    </dl>
  );
}
