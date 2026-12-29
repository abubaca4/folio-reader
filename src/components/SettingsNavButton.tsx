import { SettingsIcon } from '@/components/icons';
import { navigateTo } from '@/router/hashRouter';

export function SettingsNavButton({
  label,
  testId,
  current,
}: {
  label: string;
  testId: string;
  current?: boolean;
}) {
  return (
    <button
      type="button"
      class="nav-btn bar-icon-btn"
      data-testid={testId}
      aria-current={current ? 'page' : undefined}
      aria-label={label}
      title={label}
      onClick={(event) => {
        event.currentTarget.blur();
        navigateTo({ name: 'settings' });
      }}
    >
      <SettingsIcon className="bar-icon" />
      <span class="bottom-bar-label">{label}</span>
    </button>
  );
}
