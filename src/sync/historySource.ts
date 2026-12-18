import { parseSourceUri, type BookSourceProvider } from '@/storage/providers';

export function historyArchiveMember(item: {
  archiveInnerPath?: string;
  relativePath?: string;
  sourceUri?: string;
  pathSuffix?: string;
}): string | undefined {
  if (item.archiveInnerPath) return item.archiveInnerPath;
  for (const path of [item.relativePath, item.sourceUri, item.pathSuffix]) {
    if (!path) continue;
    const separator = path.indexOf('::');
    if (separator >= 0) return path.slice(separator + 2);
  }
}

function recordWebDavAccount(
  accounts: Map<string, string | null>,
  label: string | undefined
): void {
  if (!label) return;
  const [user, host] = label.split('~');
  if (!host) return;
  try {
    // Match the legacy username normalization, including anonymous accounts.
    const legacy = (
      decodeURIComponent(user ?? '') || new URL(`https://${decodeURIComponent(host)}`).hostname
    ).replace(/[/@:\s]+/g, '_');
    const previous = accounts.get(legacy);
    accounts.set(legacy, previous === undefined || previous === label ? label : null);
  } catch {
    /* A malformed label cannot identify a legacy account. */
  }
}

export function createHistoryAccountResolver(
  records: Iterable<{ sourceUri?: string }>,
  providers: readonly BookSourceProvider[] = []
): (sourceUri?: string) => string | undefined {
  const legacyWebDavAccounts = new Map<string, string | null>();
  for (const { sourceUri } of records) {
    const uri = sourceUri ? parseSourceUri(sourceUri) : null;
    if (uri?.providerType === 'webdav') recordWebDavAccount(legacyWebDavAccounts, uri.accountLabel);
  }
  for (const provider of providers) {
    if (provider.providerType === 'webdav')
      recordWebDavAccount(legacyWebDavAccounts, provider.getAccountLabel?.());
  }
  return (sourceUri?: string): string | undefined => {
    const uri = sourceUri ? parseSourceUri(sourceUri) : null;
    const label = uri?.accountLabel;
    return uri?.providerType === 'webdav' && label
      ? (legacyWebDavAccounts.get(label) ?? label)
      : label;
  };
}
