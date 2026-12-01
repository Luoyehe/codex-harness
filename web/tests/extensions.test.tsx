// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Api, RpcError } from '../lib/api';
import { SkillSettings } from '../components/SkillSettings';
import { PluginSettings } from '../components/PluginSettings';
import { ConfigSettings } from '../components/ConfigSettings';
import { AppCatalog, RuntimeInsights } from '../components/RuntimeInsights';
import { enabledButton } from './enabled-button';
const project = { id: 'extension-project', name: 'Extensions', cwd: '/registered/project' },
  hash = 'a'.repeat(64);
const props = (api: Api) => ({ api, project, epoch: 'first', enabled: true, onChanged: vi.fn() });
beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
type Call = { method: string; params: Record<string, unknown>; operationId?: string };
function routed(handler: (call: Call) => unknown) {
  const calls: Call[] = [],
    api = new Api();
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation(async (_url, init: RequestInit) => {
      const call: Call = JSON.parse(String(init.body));
      calls.push(call);
      try {
        const result = await handler(call);
        return { ok: true, status: 200, json: async () => ({ ok: true, result }) };
      } catch (error) {
        if (!(error instanceof RpcError)) throw error;
        return { ok: true, status: 200, json: async () => ({ ok: false, error: { code: error.code, message: error.message } }) };
      }
    }),
  );
  return { api, calls };
}
it('uses project and discovered skill identity rather than arbitrary native paths', async () => {
  let enabled = true;
  const { api, calls } = routed((call) =>
    call.method === 'skills/list'
      ? {
          data: [
            {
              cwd: project.cwd,
              errors: [],
              skills: [
                {
                  skillId: hash,
                  name: 'review',
                  description: 'Review changes',
                  path: '/native/skills/review/SKILL.md',
                  scope: 'user',
                  enabled,
                  pluginId: null,
                  dependencies: { tools: [{ type: 'mcp', value: 'local-tools' }] },
                },
              ],
            },
          ],
        }
      : call.method === 'hooks/list'
        ? {
            data: [
              {
                cwd: project.cwd,
                warnings: [],
                errors: [],
                hooks: [
                  {
                    key: 'hook',
                    eventName: 'Stop',
                    handlerType: 'command',
                    command: 'local-hook',
                    timeoutSec: 10,
                    sourcePath: '/native/hooks.toml',
                    trustStatus: 'untrusted',
                    enabled: false,
                    isManaged: false,
                    currentHash: hash,
                  },
                ],
              },
            ],
          }
        : ((enabled = false), {}),
  );
  render(<SkillSettings {...props(api)} />);
  fireEvent.click(await screen.findByRole('button', { name: '停用技能' }));
  await screen.findByRole('button', { name: '启用技能' });
  expect(calls.find((call) => call.method === 'skills/config/write')?.params).toEqual({
    projectId: project.id,
    skillId: hash,
    enabled: false,
  });
  expect(screen.getByText('local-hook')).toBeTruthy();
  expect(calls.some((call) => /hook.*(run|trust|write)/.test(call.method))).toBe(false);
});
const plugin = (extra = {}) => ({
  id: 'plugin-one',
  name: 'One',
  installed: false,
  enabled: false,
  availability: 'AVAILABLE',
  installPolicy: 'AVAILABLE',
  authPolicy: 'ON_INSTALL',
  keywords: ['design'],
  interface: { displayName: 'Design Tools', shortDescription: 'Design support' },
  ...extra,
});
const detail = (extra = {}) => ({
  plugin: {
    summary: plugin(extra),
    description: 'Tools for design',
    marketplaceName: 'local-market',
    skills: [],
    hooks: [],
    apps: [{ id: 'app', name: 'Design App' }],
    appTemplates: [],
    mcpServers: ['design-server'],
    scheduledTasks: null,
  },
  previewHash: hash,
});
function catalogResult(call: Call, extra = {}) {
  return call.method === 'plugin/read'
    ? detail(extra)
    : {
        marketplaces: [
          {
            name: 'local-market',
            path: '/native/catalog',
            interface: null,
            plugins: [plugin(extra)],
          },
        ],
        marketplaceLoadErrors: [],
      };
}
it('keeps local plugins usable through a slow or failed default catalog and retries only on request', async () => {
  let rejectRemote!: () => void;
  let attempts = 0;
  const local = { name: 'local-market', path: '/native/catalog', plugins: [plugin({ keywords: undefined, interface: null })] };
  const remote = { name: 'remote-market', path: null, plugins: [plugin({ id: 'remote-one', name: 'Remote Tool', interface: null })] };
  const { api, calls } = routed(call => {
    if (call.params.marketplaceKinds) return { marketplaces: [local] };
    if (++attempts === 1) return new Promise((_resolve, reject) => { rejectRemote = () => reject(new Error('unavailable')); });
    return { marketplaces: [local, remote] };
  });
  const settings = props(api);
  const panel = render(<PluginSettings {...settings} />);
  const localCard = await screen.findByRole('button', { name: /local-market ·/ });
  expect(screen.getByText('正在读取远程插件目录…')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '重新读取' }));
  expect(calls.map(call => call.params)).toEqual([
    { projectId: project.id, limit: 100, marketplaceKinds: ['local'] }, { projectId: project.id, limit: 100 },
  ]);
  await act(async () => rejectRemote());
  expect((await screen.findByRole('alert')).textContent).toContain('远程插件目录读取失败');
  expect(localCard.isConnected).toBe(true);
  panel.rerender(<PluginSettings {...settings} />);
  expect(attempts).toBe(1);
  fireEvent.click(screen.getByRole('button', { name: '重试完整目录' }));
  await screen.findByRole('button', { name: /Remote Tool/ });
  expect(screen.getAllByRole('button', { name: /local-market ·/ })).toHaveLength(1);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(attempts).toBe(2);
  expect(settings.onChanged).not.toHaveBeenCalled();
});
it('isolates installed plugins from an outstanding catalog read and refreshes just the selected view', async () => {
  let finish!: (result: unknown) => void;
  const { api, calls } = routed(call => {
    if (call.method === 'plugin/installed') return { marketplaces: [], marketplaceLoadErrors: [] };
    if (call.params.marketplaceKinds) return catalogResult(call);
    return new Promise(resolve => { finish = resolve; });
  });
  const settings = props(api);
  render(<PluginSettings {...settings} />);
  await waitFor(() => expect(finish).toBeTypeOf('function'));
  fireEvent.click(screen.getByRole('button', { name: '已安装' }));
  await screen.findByText('当前目录没有插件。');
  await act(async () => finish(catalogResult({ method: 'plugin/list', params: {} })));
  expect(screen.queryByRole('button', { name: /Design Tools/ })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '重新读取' }));
  expect(settings.onChanged).not.toHaveBeenCalled();
  await waitFor(() => expect(calls.filter(call => call.method === 'plugin/installed')).toHaveLength(2));
  expect(calls.filter(call => call.method === 'plugin/list')).toHaveLength(2);
});
it('jumps to the final catalog page and opens the exact remote record even when display IDs repeat', async () => {
  function row(n: number) {
    return plugin({ id: n >= 17087 ? 'shared-display-id' : `sample-${n}`,
      name: `Sample ${n}`, remotePluginId: `remote-${n}`, interface: null });
  }
  const { api, calls } = routed(call => {
    if (call.method === 'plugin/read') {
      if (call.params.remotePluginId === 'remote-17087') throw new RpcError('该插件无法唯一定位', 'plugin_unavailable');
      return detail(row(17088));
    }
    const local = Boolean(call.params.marketplaceKinds);
    const total = local ? 125 : 17088;
    const offset = Number(call.params.offset ?? 0);
    const plugins = Array.from({ length: Math.min(100, total - offset) }, (_, n) => row(n + offset + 1));
    return { snapshotId: local ? 'local-snapshot' : 'full-snapshot', totalPlugins: total, offset, limit: 100,
      marketplaces: [{ name: local ? 'local' : 'sample-market', path: local ? '/local' : null, plugins }] };
  });
  const { container } = render(<PluginSettings {...props(api)} />);
  await screen.findByText('共 171 页，17088 个插件');
  const page = screen.getByRole('combobox', { name: '插件目录页码' });
  const cards = () => container.querySelectorAll('.extension-card');
  expect(cards()).toHaveLength(100);
  fireEvent.change(page, { target: { value: '171' } });
  await screen.findByRole('button', { name: /Sample 17088/ });
  expect(cards()).toHaveLength(88);
  expect(calls.filter(call => call.method === 'plugin/list')).toHaveLength(3);
  expect(calls[calls.length - 1]!.params).toEqual({ projectId: project.id, snapshotId: 'full-snapshot', offset: 17000, limit: 100 });
  fireEvent.click(screen.getByRole('button', { name: /Sample 17087/ }));
  await screen.findByText('该插件无法唯一定位');
  fireEvent.click(screen.getByRole('button', { name: /Sample 17088/ }));
  await screen.findByRole('button', { name: '安装此插件' });
  expect(screen.getByRole('button', { name: /Sample 17087/ }).getAttribute('aria-pressed')).toBe('false');
  expect(calls.filter(call => call.method === 'plugin/read').map(call => call.params)).toEqual([
    { projectId: project.id, pluginId: 'shared-display-id', remotePluginId: 'remote-17087' },
    { projectId: project.id, pluginId: 'shared-display-id', remotePluginId: 'remote-17088' },
  ]);
  fireEvent.click(screen.getByRole('checkbox', { name: /我已查看插件内容/ }));
  fireEvent.click(await enabledButton({ name: '安装此插件' }));
  await waitFor(() => expect(calls.find(call => call.method === 'plugin/install')?.params).toMatchObject({
    pluginId: 'shared-display-id', remotePluginId: 'remote-17088', previewHash: hash,
  }));
  fireEvent.change(screen.getByRole('combobox', { name: '浏览目录' }), { target: { value: 'local' } });
  await screen.findByText('共 2 页，125 个插件');
  fireEvent.click(screen.getByRole('button', { name: '下一页插件' }));
  await screen.findByRole('button', { name: /Sample 125/ });
  expect(calls.find(call => call.params.snapshotId === 'local-snapshot')?.params).toEqual({
    projectId: project.id, marketplaceKinds: ['local'], offset: 100, snapshotId: 'local-snapshot', limit: 100,
  });
});
it('retains the visible page after failure and recovers an expired snapshot from its first page', async () => {
  let failures = 0;
  const { api, calls } = routed(call => {
    if (call.params.marketplaceKinds) return { marketplaces: [] };
    if (call.params.offset && ++failures <= 2) {
      if (failures === 1) throw new Error('network');
      throw new RpcError('目录快照已过期', 'plugin_catalog_expired');
    }
    return { snapshotId: 'current', offset: 0, limit: 100, totalPlugins: 250,
      marketplaces: [{ name: 'remote', path: null, plugins: [plugin()] }] };
  });
  render(<PluginSettings {...props(api)} />);
  fireEvent.click(await screen.findByRole('button', { name: '下一页插件' }));
  const retry = await screen.findByRole('button', { name: '重试完整目录' });
  expect(screen.getByRole('button', { name: /Design Tools/ })).toBeTruthy();
  fireEvent.click(retry);
  await screen.findByText(/目录快照已过期/);
  fireEvent.click(screen.getByRole('button', { name: '重试完整目录' }));
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  expect(calls.filter(call => !call.params.marketplaceKinds).map(call => call.params.offset)).toEqual([undefined,100,100,undefined]);
});
it('requires reviewing the selected plugin and submits the exact preview hash', async () => {
  const { api, calls } = routed((call) => catalogResult(call));
  render(<PluginSettings {...props(api)} />);
  const selected = await screen.findByRole('button', { name: /Design Tools.*Design support/ });
  // Settle the fetched preview and its consent reset before the user reviews it.
  await act(async () => { fireEvent.click(selected); });
  const install = await screen.findByRole('button', { name: '安装此插件' });
  expect((install as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(install);
  expect(calls.some((call) => call.method === 'plugin/install')).toBe(false);
  fireEvent.click(screen.getByRole('checkbox', { name: /我已查看插件内容/ }));
  fireEvent.click(await enabledButton({ name: '安装此插件' }));
  await waitFor(() => expect(calls.some((call) => call.method === 'plugin/install')).toBe(true));
  expect(calls.find((call) => call.method === 'plugin/install')?.params).toEqual({
    projectId: project.id,
    pluginId: 'plugin-one',
    previewHash: hash,
  });
});
it('does not offer installation when catalog policy restricts it', async () => {
  const { api, calls } = routed((call) => catalogResult(call, { installPolicy: 'NOT_AVAILABLE' }));
  render(<PluginSettings {...props(api)} />);
  fireEvent.click(await screen.findByRole('button', { name: /Design Tools.*Design support/ }));
  await screen.findByRole('button', { name: '安装此插件' });
  fireEvent.click(screen.getByRole('checkbox', { name: /我已查看插件内容/ }));
  fireEvent.click(screen.getByRole('button', { name: '安装此插件' }));
  expect((screen.getByRole('button', { name: '安装此插件' }) as HTMLButtonElement).disabled).toBe(
    true,
  );
  expect(calls.some((call) => call.method === 'plugin/install')).toBe(false);
});
it('recovers an unknown plugin install by its original receipt without repeating install', async () => {
  let id = '';
  const { api, calls } = routed((call) => {
    if (call.method === 'plugin/install') {
      id = call.operationId!;
      throw new Error('response lost');
    }
    if (call.method === 'operation/read')
      return {
        operationId: id,
        method: 'plugin/install',
        state: 'accepted',
        result: { pluginId: 'plugin-one' },
      };
    return catalogResult(call);
  });
  render(<PluginSettings {...props(api)} />);
  const selected = await screen.findByRole('button', { name: /Design Tools.*Design support/ });
  await act(async () => { fireEvent.click(selected); });
  await screen.findByRole('button', { name: '安装此插件' });
  fireEvent.click(screen.getByRole('checkbox', { name: /我已查看插件内容/ }));
  fireEvent.click(await enabledButton({ name: '安装此插件' }));
  fireEvent.click(await screen.findByRole('button', { name: '查询原扩展操作回执' }));
  await waitFor(() => expect(calls.some((call) => call.method === 'operation/read')).toBe(true));
  expect(calls.filter((call) => call.method === 'plugin/install')).toHaveLength(1);
  expect(calls.find((call) => call.method === 'operation/read')?.params).toEqual({
    operationId: id,
  });
});
const settings = (version = 'v1', model = 'native-model') => ({
  userVersion: version,
  config: {
    model,
    web_search: 'cached',
    developer_instructions: '[redacted]',
    mcp_servers: { private: { env: '[redacted]' } },
  },
  editableKeys: ['model', 'web_search', 'developer_instructions', 'model_context_window'],
  origins: { model: { name: { type: 'project' } } },
  layers: [],
});
const configRoute = (call: Call, version = 'v1', model = 'native-model') =>
  call.method === 'settings/read'
    ? settings(version, model)
    : call.method === 'configRequirements/read'
      ? {
          requirements: {
            allowedWebSearchModes: ['disabled', 'cached'],
            featureRequirements: { locked: true },
          },
        }
      : call.method === 'experimentalFeature/list'
        ? {
            data: [
              {
                name: 'locked',
                displayName: 'Managed feature',
                stage: 'stable',
                enabled: true,
                defaultEnabled: false,
              },
            ],
            nextCursor: null,
          }
        : { data: [], nextCursor: null };
it('writes only explicitly changed settings with the captured version and no masked values', async () => {
  const { api, calls } = routed((call) => configRoute(call));
  render(<ConfigSettings {...props(api)} project={{ ...project, id: 'config-change' }} />);
  const model = await screen.findByRole('textbox', { name: /默认模型/ });
  await waitFor(() => expect((model as HTMLInputElement).value).toBe('native-model'));
  fireEvent.change(model, { target: { value: 'new-model' } });
  fireEvent.click(screen.getByRole('button', { name: '保存 1 项配置' }));
  await waitFor(() => expect(calls.some((call) => call.method === 'settings/write')).toBe(true));
  expect(calls.find((call) => call.method === 'settings/write')?.params).toEqual({
    expectedVersion: 'v1',
    changes: [{ key: 'model', value: 'new-model' }],
  });
  expect((screen.getByRole('button', { name: '停用功能' }) as HTMLButtonElement).disabled).toBe(
    true,
  );
});
it.each(['settings-first', 'requirements-first'])(
  'preserves config edits through a version change and requires explicit comparison before rebase (%s)',
  async (order) => {
    let version = 'v1';
    let resolveSettings!: (value: unknown) => void;
    let resolveRequirements!: (value: unknown) => void;
    const refreshedSettings = new Promise((resolve) => {
      resolveSettings = resolve;
    });
    const refreshedRequirements = new Promise((resolve) => {
      resolveRequirements = resolve;
    });
    const requirements = configRoute({ method: 'configRequirements/read', params: {} });
    const { api, calls } = routed((call) => {
      if (version === 'v2' && call.method === 'settings/read') return refreshedSettings;
      if (version === 'v2' && call.method === 'configRequirements/read')
        return refreshedRequirements;
      return configRoute(call);
    });
    render(
      <ConfigSettings {...props(api)} project={{ ...project, id: `config-conflict-${order}` }} />,
    );
    const model = await screen.findByRole('textbox', { name: /默认模型/ });
    await waitFor(() => expect((model as HTMLInputElement).value).toBe('native-model'));
    fireEvent.change(model, { target: { value: 'mine' } });
    version = 'v2';
    fireEvent.click(screen.getByRole('button', { name: '重新读取配置' }));
    if (order === 'requirements-first') {
      await act(async () => {
        resolveRequirements(requirements);
      });
    }
    await act(async () => {
      resolveSettings(settings('v2', 'server-model'));
    });
    await screen.findByText('配置版本已变化');
    const save = screen.getByRole('button', { name: '保存 1 项配置' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    expect((model as HTMLInputElement).value).toBe('mine');
    expect(
      (screen.getByRole('button', { name: '采用当前配置版本' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: /我已核对变化/ }));
    fireEvent.click(screen.getByRole('button', { name: '采用当前配置版本' }));
    expect(screen.queryByText('配置版本已变化')).toBeNull();
    if (order === 'settings-first') {
      // Adopting the new version does not complete the independent policy read.
      expect(save.disabled).toBe(true);
      fireEvent.click(save);
      expect(calls.filter((call) => call.method === 'settings/write')).toHaveLength(0);
      await act(async () => {
        resolveRequirements(requirements);
      });
    }
    await waitFor(() => expect(save.disabled).toBe(false));
    expect((model as HTMLInputElement).value).toBe('mine');
    // Finishing either read must not replay the earlier click or save automatically.
    expect(calls.filter((call) => call.method === 'settings/write')).toHaveLength(0);
    fireEvent.click(save);
    await waitFor(() =>
      expect(calls.filter((call) => call.method === 'settings/write')).toHaveLength(1),
    );
    expect(calls.find((call) => call.method === 'settings/write')?.params).toEqual({
      expectedVersion: 'v2',
      changes: [{ key: 'model', value: 'mine' }],
    });
  },
);
it('keeps unsent config drafts through modal unmount and refuses masked writeback', async () => {
  const { api, calls } = routed((call) => configRoute(call)),
    p = { ...props(api), project: { ...project, id: 'config-draft' } };
  const view = render(<ConfigSettings {...p} />);
  const model = await screen.findByRole('textbox', { name: /默认模型/ });
  await waitFor(() => expect((model as HTMLInputElement).value).toBe('native-model'));
  fireEvent.change(model, { target: { value: 'keep draft' } });
  view.unmount();
  render(<ConfigSettings {...p} />);
  expect(
    ((await screen.findByRole('textbox', { name: /默认模型/ })) as HTMLInputElement).value,
  ).toBe('keep draft');
  const instructions = screen.getByRole('textbox', { name: /开发者指令/ });
  fireEvent.change(instructions, { target: { value: '[redacted] changed' } });
  await waitFor(() =>
    expect(
      (screen.getByRole('button', { name: '保存 2 项配置' }) as HTMLButtonElement).disabled,
    ).toBe(false),
  );
  fireEvent.click(screen.getByRole('button', { name: '保存 2 项配置' }));
  await screen.findByText(/遮蔽后的配置不能写回/);
  expect(calls.some((call) => call.method === 'settings/write')).toBe(false);
});
it('shows app callability independently from configured enablement and rejects unsafe links', async () => {
  const { api } = routed((call) =>
    call.method === 'app/list'
      ? {
          data: [
            {
              id: 'app',
              name: 'App One',
              description: 'External app',
              isAccessible: true,
              isEnabled: true,
              installUrl: 'javascript:alert(1)',
              pluginDisplayNames: [],
            },
          ],
          nextCursor: null,
        }
      : call.method === 'app/installed'
        ? { apps: [{ id: 'app', enabled: true, callable: false }] }
        : {
            apps: [
              {
                id: 'app',
                name: 'App One',
                description: 'External app',
                toolSummaries: [
                  {
                    name: 'change',
                    title: 'Change record',
                    description: 'Writes data',
                    isEnabled: false,
                    isReadOnly: false,
                    disabledReason: 'policy',
                  },
                ],
              },
            ],
            missingAppIds: [],
          },
  );
  render(<AppCatalog api={api} epoch="one" />);
  await screen.findByText(/已连接，工具暂不可调用/);
  expect(screen.queryByRole('link', { name: /打开连接页面/ })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '工具与权限详情' }));
  await screen.findByText(/可能更改外部数据/);
  expect(screen.getByText(/已停用.*policy/)).toBeTruthy();
});
it('requires explicit reset confirmation and keeps unavailable usage distinct from zero', async () => {
  const { api, calls } = routed((call) =>
    call.method === 'memory/status'
      ? { v2ConsolidatedThreads: 3, v2Ready: true }
      : call.method === 'account/usage/read'
        ? { summary: { lifetimeTokens: null, peakDailyTokens: 0 }, dailyUsageBuckets: [] }
        : call.method === 'account/workspaceMessages/read'
          ? { featureEnabled: false, messages: [] }
          : call.method === 'server/diagnostics'
            ? { process: { id: 123, residentMemoryBytes: null }, gauges: [] }
            : {},
  );
  render(<RuntimeInsights api={api} epoch="one" enabled onChanged={vi.fn()} />);
  await screen.findByText(/已整合 3 个会话/);
  fireEvent.click(screen.getByText('重置全局记忆', { selector: 'summary' }));
  const reset = screen.getByRole('button', { name: '确认重置全局记忆' });
  expect((reset as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(screen.getByRole('textbox', { name: /输入“重置全局记忆”/ }), {
    target: { value: '重置全局记忆' },
  });
  fireEvent.click(reset);
  await waitFor(() => expect(calls.some((call) => call.method === 'memory/reset')).toBe(true));
  expect(calls.find((call) => call.method === 'memory/reset')?.params).toEqual({ confirm: true });
  expect((await screen.findAllByText('未提供')).length).toBeGreaterThan(0);
});

it('renders supported, empty and unknown experiment stages without implying a new stage is editable', async () => {
  const {api} = routed(call => call.method === 'experimentalFeature/list'
    ? { data:['underDevelopment', '', 'futureStage'].map((stage,i) => ({name:'test'+i, displayName:'Feature '+i,stage,enabled:false,defaultEnabled:false})), nextCursor:null }
    : configRoute(call));
  render(<ConfigSettings {...props(api)} project={{...project,id:'stages'}} />);
  expect(await screen.findByText('开发中 · 已停用')).toBeTruthy();
  expect(screen.getByText('未提供 · 已停用').closest('article')?.querySelector('button')).toHaveProperty('disabled',true);
  expect(screen.getByText('未知值（futureStage） · 已停用').closest('article')?.querySelector('button')).toHaveProperty('disabled',true);
});
