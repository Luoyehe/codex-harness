import { randomUUID } from 'node:crypto';
import { canonical, DeliveryError, integer, jsonBytes, object, string, type CallContext, type JsonObject, type JsonValue } from './types.js';

const ttlMs = 10 * 60_000;
const totalBytes = 48 * 1024 * 1024;
const snapshotBytes = 24 * 1024 * 1024;
const maxSnapshots = 16;
const blockSize = 100;

interface Market {
  header: JsonObject;
  start: number;
  count: number;
  blocks: string[];
}
interface Catalog {
  markets: Market[];
  errors: JsonValue[];
  featured: Set<string>;
  count: number;
  bytes: number;
}
interface Snapshot {
  owner: string;
  channel: string | undefined;
  query: string;
  expires: number;
  catalog?: Catalog;
}

function preview(value: JsonValue | undefined, max: number): string | null {
  if (typeof value !== 'string') return null;
  if (value.length <= max) return value;
  let end = max - 1;
  if (value.charCodeAt(end - 1) >= 0xd800 && value.charCodeAt(end - 1) <= 0xdbff) end--;
  return value.slice(0, end) + '…';
}

function card(value: JsonValue): JsonObject {
  const plugin = object(value);
  const info = plugin.interface ? object(plugin.interface) : undefined;
  return {
    id: plugin.id!, name: plugin.name!, remotePluginId: plugin.remotePluginId ?? null,
    installed: plugin.installed!, enabled: plugin.enabled!,
    interface: info ? { displayName: preview(info.displayName, 256), shortDescription: preview(info.shortDescription, 512) } : null,
    keywords: Array.isArray(plugin.keywords) ? plugin.keywords.slice(0, 4).map(word => preview(word, 64)) : [],
  };
}

function snapshotOf(source: JsonObject): Catalog {
  // Detach cached metadata from the much larger native JSON string as well.
  const errorsJson = jsonBytes(source.marketplaceLoadErrors ?? [], 512 * 1024);
  const featuredJson = jsonBytes(source.featuredPluginIds ?? [], 1024 * 1024);
  const errors = JSON.parse(errorsJson) as JsonValue[];
  const featured = new Set(JSON.parse(featuredJson) as string[]);
  const markets: Market[] = [];
  let count = 0;
  let bytes = Buffer.byteLength(errorsJson) + Buffer.byteLength(featuredJson) + 64 * featured.size;
  for (const entry of source.marketplaces as JsonValue[]) {
    const { plugins, ...header } = object(entry);
    const rows = plugins as JsonValue[];
    const headerJson = jsonBytes(header, 64 * 1024);
    const market: Market = { header: JSON.parse(headerJson) as JsonObject, start: count, count: rows.length, blocks: [] };
    bytes += Buffer.byteLength(headerJson) + 128;
    for (let i = 0; i < rows.length; i += blockSize) {
      // Detached serialized blocks retain only card fields; page reads decode at most two blocks per intersecting market.
      const block = jsonBytes(rows.slice(i, i + blockSize).map(card), 2 * 1024 * 1024);
      bytes += Buffer.byteLength(block) + 64;
      if (bytes > snapshotBytes) throw new DeliveryError('plugin_catalog_capacity', '插件目录索引超出容量，请使用插件搜索。');
      market.blocks.push(block);
    }
    markets.push(market);
    count += rows.length;
  }
  if (bytes > snapshotBytes) throw new DeliveryError('plugin_catalog_capacity', '插件目录索引超出容量，请使用插件搜索。');
  return { markets, errors, featured, count, bytes };
}

function expired(): DeliveryError {
  return new DeliveryError('plugin_catalog_expired', '插件目录已更新或已过期，请重新读取目录。');
}

export class PluginCatalogPages {
  private snapshots = new Map<string, Snapshot>();

  disconnect(owner?: string, channel?: string): void {
    for (const [id, row] of this.snapshots) {
      if ((owner === undefined || row.owner === owner) && (channel === undefined || row.channel === channel)) this.snapshots.delete(id);
    }
  }

  async read(method: string, nativeParams: JsonObject, paging: JsonObject, context: CallContext, load: () => Promise<JsonObject>): Promise<JsonObject> {
    const limit = integer(paging.limit, 'limit', 1, 100);
    const offset = integer(paging.offset ?? 0, 'offset', 0, Number.MAX_SAFE_INTEGER);
    const query = canonical([method, context.projectId ?? null, nativeParams.cwds!, nativeParams.marketplaceKinds ?? null]);
    const now = Date.now();
    for (const [key, value] of this.snapshots) if (value.expires <= now) this.snapshots.delete(key);
    let id: string;
    let catalog: Catalog;
    if (paging.snapshotId !== undefined) {
      id = string(paging.snapshotId, 'snapshotId', 36);
      const existing = this.snapshots.get(id);
      if (!existing?.catalog || existing.owner !== context.clientId || existing.channel !== context.eventChannelId || existing.query !== query) throw expired();
      catalog = existing.catalog;
      existing.expires = now + ttlMs;
      this.snapshots.delete(id);
      this.snapshots.set(id, existing);
    } else {
      if (offset !== 0) throw expired();
      this.makeRoom(0, 1);
      id = randomUUID();
      const row: Snapshot = { owner: context.clientId, channel: context.eventChannelId, query, expires: now + ttlMs };
      this.snapshots.set(id, row);
      try {
        const source = await load();
        if (this.snapshots.get(id) !== row) throw expired();
        catalog = snapshotOf(source);
        this.makeRoom(catalog.bytes, 0);
        row.catalog = catalog;
      } catch (error) {
        this.snapshots.delete(id);
        throw error;
      }
    }
    if (offset > 0 && offset >= catalog.count) throw new DeliveryError('invalid_params', '插件目录页超出范围。');
    const featuredPluginIds: string[] = [];
    const marketplaces = catalog.markets.map(({ header, blocks, start, count }) => {
      const first = Math.max(0, offset - start);
      const end = Math.min(count, offset + limit - start);
      const plugins: JsonObject[] = [];
      for (let pos = first; pos < end;) {
        const block = JSON.parse(blocks[Math.floor(pos / blockSize)]!) as JsonObject[];
        const within = pos % blockSize;
        const take = Math.min(end - pos, block.length - within);
        for (const p of block.slice(within, within + take)) {
          plugins.push(p);
          if (catalog.featured.has(p.id as string)) featuredPluginIds.push(p.id as string);
        }
        pos += take;
      }
      return { ...header, plugins };
    });
    const page = { marketplaces, marketplaceLoadErrors: catalog.errors, featuredPluginIds, snapshotId: id, offset, limit, totalPlugins: catalog.count };
    jsonBytes(page, 4 * 1024 * 1024);
    return page;
  }

  private makeRoom(bytes: number, slots: number): void {
    let retained = 0;
    for (const row of this.snapshots.values()) retained += row.catalog?.bytes ?? 0;
    for (const [id, row] of this.snapshots) {
      if (this.snapshots.size + slots <= maxSnapshots && retained + bytes <= totalBytes) return;
      if (row.catalog) {
        this.snapshots.delete(id);
        retained -= row.catalog.bytes;
      }
    }
    if (this.snapshots.size + slots > maxSnapshots || retained + bytes > totalBytes) throw new DeliveryError('capacity', '插件目录读取繁忙，请稍后重试。');
  }
}
