export const REMOTE_PLUGIN_CATALOG_NATIVE_MS = 60_000;
export const REMOTE_PLUGIN_CATALOG_BROWSER_MS = REMOTE_PLUGIN_CATALOG_NATIVE_MS + 10_000;

/** An omitted kind filter includes the upstream default remote catalog when enabled. */
export function readsRemotePluginCatalog(method: string, params: unknown): boolean {
  if (method !== 'plugin/list') return false;
  if (!params || typeof params !== 'object' || !('marketplaceKinds' in params)) return true;
  const kinds = params.marketplaceKinds;
  return !Array.isArray(kinds) || kinds.length === 0 || kinds.some(kind => kind !== 'local');
}
