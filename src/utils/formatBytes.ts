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

export function formatShortDate(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  const yy = String(d.getFullYear() % 100).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}
