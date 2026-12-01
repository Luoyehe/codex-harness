import { DeliveryError, jsonBytes, object, type JsonObject, type JsonValue } from './types.js';
import { validateNativePluginCatalog } from './validation.js';

export type PluginCatalogSchema = 'PluginListResponse' | 'PluginInstalledResponse' | 'PluginSearchResponse';
export function pluginCatalogSchema(method: string): PluginCatalogSchema | undefined {
  if (method === 'plugin/list') return 'PluginListResponse';
  if (method === 'plugin/installed') return 'PluginInstalledResponse';
  if (method === 'plugin/search') return 'PluginSearchResponse';
  return undefined;
}

// The pinned CLI returns its entire remote directory in one newline-delimited response.
// These limits apply to a recognised catalog reply only. Wire pages for browsers keep
// their ordinary limits. Bound JSON complexity before allocating the parsed tree.
export const pluginCatalogFrameBytes = 96 * 1024 * 1024;
export function boundedCatalogFrame(bytes: Buffer): boolean {
  let depth = 0, tokens = 0, quoted = false;
  for (let i = 0; i < bytes.length; i++) {
    const c = bytes[i];
    if (quoted) {
      if (c === 92) i++;
      else if (c === 34) quoted = false;
    } else if (c === 34) quoted = true;
    else if (c === 123 || c === 91) {
      if (++depth > 64 || ++tokens > 4_000_000) return false;
    } else if (c === 125 || c === 93) depth--;
    else if ((c === 44 || c === 58) && ++tokens > 4_000_000) return false;
  }
  return true;
}
export function hasCatalogRows(value: unknown, schema: PluginCatalogSchema): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return Array.isArray((value as JsonObject)[schema === 'PluginSearchResponse' ? 'data' : 'marketplaces']);
}

function compactSummary(value: JsonValue): JsonObject {
  const plugin = object(value);
  // Keep authorization, installation, sharing and native locator information intact.
  // The detail call supplies full presentation metadata when a card is opened.
  const result: JsonObject = {};
  for (const key of ['id','name','source','installed','enabled','authPolicy','installPolicy','availability',
    'remotePluginId','version','localVersion','shareContext','installedAt','installPolicySource',
    'mustShowInstallationInterstitial','disabledReason','eligiblePlanTypes']) {
    if (plugin[key] != null) result[key] = plugin[key];
  }
  if (plugin.interface) {
    const ui = object(plugin.interface);
    result.interface = { displayName: ui.displayName ?? null, shortDescription: ui.shortDescription ?? null,
      capabilities: [], screenshots: [], screenshotUrls: [] };
  }
  // Keywords are a fallback card preview. Remote search still queries the native index.
  if (Array.isArray(plugin.keywords)) {
    result.keywords = plugin.keywords.slice(0, 8).map(word => {
      const text = word as string;
      return text.length > 128 ? text.slice(0, 128).toWellFormed() + '…' : text;
    });
  }
  return result;
}

export function preparePluginCatalog(schema: PluginCatalogSchema, value: JsonValue): JsonObject {
  validateNativePluginCatalog(schema, value);
  const result = object(value);
  const markets = result.marketplaces as JsonObject[] | undefined;
  const count = markets ? markets.reduce((sum, market) => sum + (market.plugins as JsonValue[]).length, 0) : (result.data as JsonValue[]).length;
  if (count > 65_536) throw new DeliveryError('capacity', '插件目录超过可读取的条目上限。');
  if (count <= 256) {
    try { jsonBytes(result, 512 * 1024); return result; }
    catch (e) { if (!(e instanceof DeliveryError) || e.code !== 'capacity') throw e; }
  }
  if (markets) return { ...result, marketplaces: markets.map(market => ({ ...market, plugins: (market.plugins as JsonValue[]).map(compactSummary) })) };
  return { ...result, data: (result.data as JsonObject[]).map(row => ({ ...row, plugin: compactSummary(row.plugin!) })) };
}
