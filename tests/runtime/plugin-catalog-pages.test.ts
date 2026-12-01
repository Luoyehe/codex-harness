import { describe, expect, test, vi } from 'vitest';
import { safeJson } from '../../src/core/validation.js';
import { Extensions } from '../../src/runtime/extensions.js';
import { DiagnosticRedactor } from '../../src/runtime/redaction.js';
import { PluginCatalogPages } from '../../src/runtime/plugin-catalog-pages.js';
import { object, type JsonObject, type JsonValue } from '../../src/runtime/types.js';

const context = { clientId: 'reader', eventChannelId: 'channel', projectId: 'project' };
const cwd = '/project';
function rows(catalog: JsonObject): JsonObject[] {
  return (catalog.marketplaces as JsonObject[]).flatMap(market => market.plugins as JsonObject[]);
}
function listing(n: number) {
  const plugins = Array.from({ length: n }, (_, i) => ({
    id: 'plugin-' + (i % 1000), remotePluginId: 'remote-' + i, name: 'name-' + (i % 1000), source: { type: 'remote' },
    installed: false, enabled: false, installPolicy: 'AVAILABLE', authPolicy: 'ON_USE', availability: 'AVAILABLE',
    keywords: ['key'], interface: null,
  }));
  const market = (name: string, plugins: JsonValue[]) => ({ name, path: null, plugins });
  return { marketplaces: [market('first', plugins.slice(0, 5)), market('empty', []), market('last', plugins.slice(5))],
    marketplaceLoadErrors: [], featuredPluginIds: ['plugin-3'] };
}
describe('browsing plugin catalog pages', () => {
  test('enumerates every row in one native snapshot through the normal gateway response budget, including duplicates and a partial final page', async () => {
    const native = vi.fn(async () => listing(17_088));
    const extensions = new Extensions({ native, cwd: () => cwd, configure: () => { throw Error(); }, redactor: new DiagnosticRedactor({}) });
    const first = object(await extensions.call('plugin/list', { cwd, limit: 100 }, context));
    expect(first.totalPlugins).toBe(17_088);
    expect(rows(first)).toHaveLength(100);
    expect((first.marketplaces as JsonObject[]).map(m => (m.plugins as JsonObject[]).length)).toEqual([5, 0, 95]);
    const seen = new Set<string>();
    for (let offset = 0; offset < 17_088; offset += 100) {
      const page = offset === 0 ? first : object(await extensions.call('plugin/list', { cwd, limit: 100, snapshotId: first.snapshotId!, offset }, context));
      expect(page.offset).toBe(offset);
      safeJson(JSON.stringify({ ok: true, result: page }));
      const cards = rows(page);
      expect(cards).toHaveLength(Math.min(100, 17_088 - offset));
      cards.forEach((card, i) => {
        if (card.remotePluginId !== 'remote-' + (offset + i)) throw Error('wrong plugin row');
        seen.add(card.remotePluginId as string);
      });
    }
    expect(seen.size).toBe(17_088);
    expect(native).toHaveBeenCalledTimes(1);
    const old = { cwd, limit: 100, snapshotId: first.snapshotId!, offset: 17_000 };
    extensions.notification('account/updated', {});
    await expect(extensions.call('plugin/list', old, context)).rejects.toMatchObject({ code: 'plugin_catalog_expired' });
  });

  test('binds pages to owner, channel, project, method and filters; drops a read that completes after disconnect', async () => {
    const pages = new PluginCatalogPages();
    const params = { cwds: [cwd] };
    const load = vi.fn(async () => listing(12));
    const first = await pages.read('plugin/list', params, { limit: 5 }, context, load);
    const next = { limit: 5, snapshotId: first.snapshotId!, offset: 5 };
    for (const changed of [{ clientId: 'other' }, { eventChannelId: 'other' }, { projectId: 'other' }])
      await expect(pages.read('plugin/list', params, next, { ...context, ...changed }, load)).rejects.toMatchObject({ code: 'plugin_catalog_expired' });
    await expect(pages.read('plugin/list', { ...params, marketplaceKinds: ['local'] }, next, context, load)).rejects.toMatchObject({ code: 'plugin_catalog_expired' });
    await expect(pages.read('plugin/installed', params, next, context, load)).rejects.toMatchObject({ code: 'plugin_catalog_expired' });
    expect(rows(await pages.read('plugin/list', params, next, context, load))[0]!.remotePluginId).toBe('remote-5');
    await expect(pages.read('plugin/list', params, { ...next, offset: 12 }, context, load)).rejects.toMatchObject({ code: 'invalid_params' });
    let finish!: (r: JsonObject) => void;
    const inflight = pages.read('plugin/list', params, { limit: 5 }, context, () => new Promise(resolve => { finish = resolve; }));
    pages.disconnect(context.clientId, context.eventChannelId);
    finish(listing(4));
    await expect(inflight).rejects.toMatchObject({ code: 'plugin_catalog_expired' });
    await expect(pages.read('plugin/list', params, next, context, load)).rejects.toMatchObject({ code: 'plugin_catalog_expired' });
    expect(load).toHaveBeenCalledTimes(1);
  });
});
