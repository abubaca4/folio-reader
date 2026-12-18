export function getFileExtensionLabel(name: string): string {
  const lower = name.trim().toLowerCase();
  if (lower.endsWith('.fb2.zip')) return 'FB2.ZIP';
  const dotIdx = lower.lastIndexOf('.');
  if (dotIdx > 0 && dotIdx < lower.length - 1) {
    return lower.slice(dotIdx + 1).toUpperCase();
  }
  return 'FILE';
}
