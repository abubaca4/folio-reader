import { t } from '@/i18n';

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return t('common.bytes', { value: 0 });
  }
  const kb = 1024;
  const mb = kb * 1024;
  const gb = mb * 1024;
  if (bytes >= gb) {
    return t('common.gb', { value: (bytes / gb).toFixed(2) });
  }
  if (bytes >= mb) {
    return t('common.mb', { value: (bytes / mb).toFixed(1) });
  }
  if (bytes >= kb) {
    return t('common.kb', { value: (bytes / kb).toFixed(1) });
  }
  return t('common.bytes', { value: Math.round(bytes) });
}
