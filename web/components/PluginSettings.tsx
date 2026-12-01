import { hookEventLabel, statusLabel, pluginAuthPolicies, pluginAvailability, pluginInstallPolicy } from '../lib/status-labels';
import { useEffect, useRef, useState } from 'react';
import { useSettingsDraft } from '../hooks/useSettingsDraft';
import type { PluginListResponse } from '../../protocol/ts/v2/PluginListResponse';
import type { PluginSearchResult } from '../../protocol/ts/v2/PluginSearchResult';
import type { PluginReadResponse } from '../../protocol/ts/v2/PluginReadResponse';
import { RpcError, type Api } from '../lib/api';
import { safeUrl, type Project } from '../lib/types';
import { useResource } from '../hooks/useResource';
import { usePaged } from '../hooks/usePaged';
import { ExtensionStatus, ReadState, useExtensionAction } from './ExtensionControls';
const CATALOG_PAGE_SIZE = 100;
type PluginSummary = PluginSearchResult['plugin'];
type CatalogCard = Pick<PluginSummary, 'id' | 'name' | 'remotePluginId' | 'installed' | 'enabled' | 'keywords'> & {
  interface: Pick<NonNullable<PluginSummary['interface']>, 'displayName' | 'shortDescription'> | null;
};
type CatalogMarket = Omit<PluginListResponse['marketplaces'][number], 'plugins'> & { plugins: CatalogCard[] };
type CatalogPage = Omit<PluginListResponse, 'marketplaces'> & {
  marketplaces: CatalogMarket[];
  snapshotId: string;
  totalPlugins: number;
  offset: number;
  limit: number;
};
type SelectedPlugin = { key: string; id: string; remotePluginId?: string };

function usePluginDirectory(api: Api, projectId: string, key: string, mode: 'local' | 'complete' | 'installed', enabled: boolean) {
  const scope = JSON.stringify([key, mode]);
  const position = useRef<{ scope: string; snapshotId: string; offset: number } | undefined>(undefined);
  const directory = useResource(scope, async signal => {
    const target = position.current?.scope === scope ? position.current : undefined;
    try {
      return await api.call<CatalogPage>(mode === 'installed' ? 'plugin/installed' : 'plugin/list', {
        projectId, limit: CATALOG_PAGE_SIZE,
        ...(mode === 'local' ? { marketplaceKinds: ['local'] } : {}),
        ...(target ? { snapshotId: target.snapshotId, offset: target.offset } : {}),
      }, signal);
    } catch (error) {
      if (error instanceof RpcError && error.code === 'plugin_catalog_expired' && position.current === target)
        position.current = undefined;
      throw error;
    }
  }, enabled, true);
  function goTo(offset: number) {
    if (!directory.data?.snapshotId) return;
    position.current = { scope, snapshotId: directory.data.snapshotId, offset };
    directory.refresh();
  }
  function reload() {
    position.current = undefined;
    directory.refresh();
  }
  return { ...directory, goTo, reload };
}

export function PluginSettings({
  api,
  project,
  epoch,
  enabled,
  onChanged,
  visible = true,
}: {
  visible?: boolean;
  api: Api;
  project: Project;
  epoch: string;
  enabled: boolean;
  onChanged: () => void;
}) {
  const action = useExtensionAction(api, enabled && visible, onChanged, `${project.id}:${epoch}`),
    key = `${project.id}:${epoch}:${action.revision}`;
  const [view, setView] = useState('catalog'),
    [term, setTerm] = useState(''),
    [query, setQuery] = useState(''),
    [scope, setScope] = useState('global'),
    [selected, setSelected] = useState<SelectedPlugin>(),
    [consent, setConsent] = useState(false),
    [skill, setSkill] = useState('');
  const [localOnly, setLocalOnly] = useState(false);
  const pagePicker = useRef<HTMLSelectElement>(null);
  const [marketForm, setMarketForm] = useState(false),
    [sourceType, setSourceType] = useState('project'),
    [source, setSource] = useState(''),
    [refName, setRefName] = useState(''),
    [marketConsent, setMarketConsent] = useState(false),
    [marketAction, setMarketAction] = useState<{ method: string; name: string }>();
  useSettingsDraft(Boolean(source || refName));
  const catalog = usePluginDirectory(api, project.id, key, view === 'installed' ? 'installed' : 'local',
    visible && view !== 'search');
  const complete = usePluginDirectory(api, project.id, key, 'complete',
    visible && view === 'catalog' && Boolean(catalog.data || catalog.error));
  const identity = selected ? { pluginId: selected.id, ...(selected.remotePluginId ? { remotePluginId: selected.remotePluginId } : {}) } : {};
  const search = usePaged<PluginSearchResult>(
    api,
    'plugin/search',
    { projectId: project.id, searchTerm: query, scope },
    `${key}:${query}:${scope}`,
    visible && view === 'search' && Boolean(query),
  );
  const detail = useResource(
    `${key}:${selected?.key ?? ''}`,
    (signal) =>
      api.call<Omit<PluginReadResponse, 'plugin'> & { previewHash: string; plugin: Omit<PluginReadResponse['plugin'], 'skills'> & {
        skills: (PluginReadResponse['plugin']['skills'][number] & { skillPreviewAllowed?: boolean })[] } }>(
        'plugin/read',
        { projectId: project.id, ...identity },
        signal,
      ),
    visible && Boolean(selected),
  );
  const contents = useResource(
    `${key}:${selected?.key ?? ''}:${skill}`,
    (signal) =>
      api.call<{ contents: string | null }>(
        'plugin/skill/read',
        { projectId: project.id, ...identity, skillName: skill },
        signal,
      ),
    visible && Boolean(selected && skill) && detail.data?.plugin.skills.some(row => row.name === skill && row.skillPreviewAllowed === true) === true,
  );
  useEffect(() => {
    setConsent(false);
    setSkill('');
  }, [selected, detail.data?.previewHash]);
  useEffect(() => { setConsent(false); setMarketConsent(false); setMarketAction(undefined); },
    [visible, enabled, epoch]);
  const marketKey = (market: CatalogMarket) => JSON.stringify([market.name, market.path]);
  const showComplete = view === 'catalog' && !localOnly;
  // Keep the local list interactive while the first remote page is outstanding.
  const active = showComplete && complete.data ? complete : catalog;
  const markets = active.data?.marketplaces ?? [];
  const sources = [...new Map([...(catalog.data?.marketplaces ?? []), ...(complete.data?.marketplaces ?? [])]
    .map(market => [marketKey(market), market])).values()];
  const sourceErrors = active.data?.marketplaceLoadErrors ?? [];
  function refreshView() {
    if (view === 'search') search.refresh();
    else {
      catalog.reload();
      if (showComplete && (catalog.data || catalog.error)) complete.reload();
    }
    if (selected) detail.refresh();
    if (skill) contents.refresh();
  }
  function changeView(next: string) {
    if (next !== view) setSelected(undefined);
    setView(next);
  }
  const rows =
    view === 'search'
      ? search.items
      : markets.flatMap((market) =>
          market.plugins.map((plugin) => ({
            plugin,
            marketplaceName: market.name,
            marketplacePath: market.path,
          })),
        );
  const pageSize = active.data?.limit ?? Math.max(1, rows.length);
  const total = active.data?.totalPlugins ?? rows.length;
  const pages = view === 'search' ? 1 : Math.ceil(total / pageSize);
  const page = 1 + Math.floor((active.data?.offset ?? 0) / pageSize);
  function changePage(next: number) {
    active.goTo((next - 1) * pageSize);
    setSelected(undefined);
    pagePicker.current?.scrollIntoView?.({ block: 'nearest' });
  }
  const plugin = detail.data?.plugin,
    summary = plugin?.summary;
  const installable =
    summary?.availability === 'AVAILABLE' &&
    summary.installPolicy !== 'NOT_AVAILABLE' &&
    /^[a-f0-9]{64}$/.test(detail.data?.previewHash ?? '');
  const link = (url: unknown, label: string) =>
    safeUrl(url) ? (
      <a href={safeUrl(url)} target="_blank" rel="noreferrer">
        {label} ↗
      </a>
    ) : null;
  return (
    <section className="stack" hidden={!visible} inert={!visible}
      onClickCapture={(event) => { if (!visible) { event.preventDefault(); event.stopPropagation(); } }}
      onSubmitCapture={(event) => { if (!visible) { event.preventDefault(); event.stopPropagation(); } }}>
      <div className="section-heading">
        <h3>插件与市场</h3>
        <button className="button small" disabled={view === 'search' ? search.loading : catalog.loading || (showComplete && complete.loading)} onClick={refreshView}>
          重新读取
        </button>
      </div>
      <ExtensionStatus api={api} action={action} />
      <div className="inline wrap">
        <button
          className="button small"
          aria-pressed={view === 'catalog'}
          onClick={() => changeView('catalog')}
        >
          插件目录
        </button>
        <button
          className="button small"
          aria-pressed={view === 'installed'}
          onClick={() => changeView('installed')}
        >
          已安装
        </button>
        <button
          className="button small"
          disabled={action.disabled}
          onClick={() =>
            void action.run(
              'plugin/reconcile',
              {},
              '插件更新请求已受理，正在读取安装状态；请同时核对 应用与 MCP 是否可用。',
            )
          }
        >
          检查并更新已安装插件
        </button>
      </div>
      <form
        className="extension-search"
        onSubmit={(event) => {
          event.preventDefault();
          if (term.trim()) {
            setQuery(term.trim());
            changeView('search');
          }
        }}
      >
        <label className="field">
          搜索插件
          <input value={term} onChange={(event) => setTerm(event.target.value)} maxLength={512} />
        </label>
        <label className="field">
          目录范围
          <select value={scope} onChange={(event) => setScope(event.target.value)}>
            <option value="global">全部目录</option>
            <option value="workspace">工作区</option>
            <option value="personal">个人</option>
          </select>
        </label>
        <button className="button" disabled={!term.trim()}>
          搜索
        </button>
      </form>
      {view === 'catalog' ? <>
        <label className="field">浏览目录
          <select value={localOnly ? 'local' : 'complete'} onChange={event => {
            setLocalOnly(event.target.value === 'local');
            setSelected(undefined);
          }}>
            <option value="complete">完整目录</option>
            <option value="local">本地目录</option>
          </select>
        </label>
        {catalog.loading && active === catalog && <p className="muted" role="status">正在读取本地插件目录…</p>}
        {catalog.error && active === catalog && <p className="error" role="alert">本地插件目录读取失败。{catalog.error}</p>}
        {showComplete && complete.loading && <p className="muted" role="status">正在读取远程插件目录…</p>}
        {showComplete && complete.error && <p className="error" role="alert">远程插件目录读取失败。{complete.error}</p>}
        {showComplete && !complete.loading && (complete.error || (complete.data && sourceErrors.length > 0)) &&
          <button className="button small" onClick={complete.refresh}>重试完整目录</button>}
      </> : <ReadState {...(view === 'search' ? search : catalog)} />}
      {sourceErrors.map((error, index) => (
        <p className="error" role="alert" key={index}>
          {error.message}
        </p>
      ))}
      {pages > 1 && (
        <label className="inline wrap small">
          插件目录页码
          <select ref={pagePicker} aria-label="插件目录页码" value={page} onChange={event => changePage(Number(event.target.value))}>
            {Array.from({ length: pages }, (_, index) => (
              <option key={index} value={index + 1}>第 {index + 1} 页</option>
            ))}
          </select>
          <span>共 {pages} 页，{total} 个插件</span>
        </label>
      )}
      <div className="extension-cards">
        {rows.map(({ plugin: item, marketplaceName, marketplacePath }) => {
          const rowKey = JSON.stringify([marketplaceName, marketplacePath, item.id, item.remotePluginId]);
          return <button
            className={`extension-card ${selected?.key === rowKey ? 'selected' : ''}`}
            key={rowKey} aria-pressed={selected?.key === rowKey}
            onClick={() => {
              if (selected?.key !== rowKey) setSelected({ key: rowKey, id: item.id,
                ...(item.remotePluginId ? { remotePluginId: item.remotePluginId } : {}) });
            }}
          >
            <strong>{item.interface?.displayName ?? item.name}</strong>
            <span className="small">
              {item.interface?.shortDescription ?? item.keywords?.join(' · ')}
            </span>
            <span className="small muted">
              {marketplaceName} · {item.installed ? '已安装' : '未安装'} ·{' '}
              {item.enabled ? '启用' : '停用'}
            </span>
          </button>;
        })}
      </div>
      {pages > 1 && (
        <nav className="inline wrap" aria-label="插件目录翻页">
          <button className="button small" disabled={page === 1 || active.loading} onClick={() => changePage(page - 1)}>上一页插件</button>
          <button className="button small" disabled={page === pages || active.loading} onClick={() => changePage(page + 1)}>下一页插件</button>
        </nav>
      )}
      {view === 'search' && search.hasMore && (
        <button className="button" disabled={search.loading} onClick={() => void search.more()}>
          更多搜索结果
        </button>
      )}
      {!rows.length &&
        !(view === 'search'
          ? search.loading || search.error
          : active.loading || active.error || (showComplete && (complete.loading || complete.error)) || sourceErrors.length > 0) && <p className="muted">当前目录没有插件。</p>}
      {selected && (
        <section className="info-card stack">
          <ReadState {...detail} />
          {plugin && summary && (
            <>
              <div className="section-heading">
                <h3>{summary.interface?.displayName ?? summary.name}</h3>
                <span className="badge">{statusLabel(summary.availability, pluginAvailability)}</span>
              </div>
              <p>{plugin.description ?? summary.interface?.longDescription}</p>
              <p className="small">
                版本 {summary.localVersion ?? summary.version ?? '未提供'} · 安装策略{' '}
                {statusLabel(summary.installPolicy, pluginInstallPolicy)} ·{' '}
                {statusLabel(summary.authPolicy, pluginAuthPolicies)}
              </p>
              {summary.disabledReason && (
                <p className="workspace-warning">限制原因：{String(summary.disabledReason)}</p>
              )}
              <div className="inline wrap">
                {link(summary.interface?.websiteUrl, '网站')}
                {link(summary.interface?.privacyPolicyUrl, '隐私政策')}
                {link(summary.interface?.termsOfServiceUrl, '使用条款')}
              </div>
              <h4>此插件提供</h4>
              <ul>
                <li>技能：{plugin.skills.map((row) => row.name).join('、') || '无'}</li>
                <li>钩子：{plugin.hooks.map((row) => hookEventLabel(row.eventName)).join('、') || '无'}</li>
                <li>MCP 服务：{plugin.mcpServers.join('、') || '无'}</li>
                <li>应用：{plugin.apps.map((row) => row.name).join('、') || '无'}</li>
                <li>计划任务：{plugin.scheduledTasks?.length ?? 0}</li>
              </ul>
              {plugin.onboardingSkill && (
                <p className="small">入门技能：{plugin.onboardingSkill.name}</p>
              )}
              {plugin.scheduledTasks && plugin.scheduledTasks.length > 0 && (
                <details>
                  <summary>查看计划任务内容</summary>
                  {plugin.scheduledTasks.map((task) => (
                    <div className="stack" key={task.key}>
                      <strong>{task.name}</strong>
                      <p>{task.prompt}</p>
                      <pre className="raw">{JSON.stringify(task.schedule, null, 2)}</pre>
                    </div>
                  ))}
                </details>
              )}
              {plugin.appTemplates.length > 0 && (
                <details>
                  <summary>应用模板与依赖</summary>
                  <ul>
                    {plugin.appTemplates.map((template) => (
                      <li key={template.templateId}>
                        {template.name}
                        <p>{template.description}</p>
                        {template.reason && <p>{String(template.reason)}</p>}
                      </li>
                    ))}
                  </ul>
                </details>
              )}
              {plugin.skills.length > 0 && (
                <label className="field">
                  查看技能说明
                  {plugin.skills.some(row => row.skillPreviewAllowed !== true) && <span className="muted">此技能正文不在当前项目可预览的目录内。请切换到配置该本地市场的来源项目查看不可选的技能。</span>}
                  <select disabled={!plugin.skills.some(row => row.skillPreviewAllowed === true)} value={skill} onChange={(event) => setSkill(event.target.value)}>
                    <option value="">选择技能</option>
                    {plugin.skills.map((row) => (
                      <option key={row.name} value={row.name} disabled={row.skillPreviewAllowed !== true}>
                        {row.name}{row.skillPreviewAllowed === true ? '' : '（当前项目无法预览）'}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {skill && (
                <>
                  <ReadState {...contents} />
                  {contents.data && (
                    <pre className="raw">{contents.data.contents ?? '目录没有提供技能正文。'}</pre>
                  )}
                </>
              )}
              <label className="check-row">
                <input
                  type="checkbox"
                  checked={consent}
                  onChange={(event) => setConsent(event.target.checked)}
                />
                {summary.installed
                  ? '确认卸载此插件，其工具将不再可用'
                  : '我已查看插件内容、权限与认证要求，确认安装'}
              </label>
              <button
                className={`button ${summary.installed ? 'danger' : 'primary'}`}
                disabled={action.disabled || !consent || (!summary.installed && !installable)}
                onClick={() =>
                  void action.run(
                    summary.installed ? 'plugin/uninstall' : 'plugin/install',
                    {
                      projectId: project.id,
                      ...identity,
                      ...(!summary.installed ? { previewHash: detail.data!.previewHash } : {}),
                    },
                    '操作已受理。请核对重新读取的安装状态，并在 应用或 MCP 中完成所需认证。',
                  )
                }
              >
                {summary.installed ? '卸载插件' : '安装此插件'}
              </button>
            </>
          )}
        </section>
      )}
      <div className="section-heading">
        <h3>市场来源</h3>
        <button
          className="button small"
          onClick={() => {
            setMarketForm(!marketForm);
            setMarketConsent(false);
          }}
        >
          添加市场
        </button>
      </div>
      {sources.map((market) => (
        <div className="info-card stack" key={marketKey(market)}>
          <strong>{market.interface?.displayName ?? market.name}</strong>
          <p className="small path">{market.path ?? '远程目录'}</p>
          <div className="inline wrap">
            <button
              className="button small"
              disabled={action.disabled}
              onClick={() => setMarketAction({ method: 'marketplace/upgrade', name: market.name })}
            >
              升级市场
            </button>
            <button
              className="button danger small"
              disabled={action.disabled}
              onClick={() => setMarketAction({ method: 'marketplace/remove', name: market.name })}
            >
              移除市场
            </button>
          </div>
        </div>
      ))}
      {marketAction && (
        <div className="workspace-warning">
          <p>
            {marketAction.method === 'marketplace/remove' ? '确认移除市场来源' : '确认升级市场来源'}
            ：{marketAction.name}
          </p>
          <div className="inline">
            <button
              className="button primary small"
              disabled={action.disabled}
              onClick={async () => {
                const result = await action.run(marketAction.method, {
                  projectId: project.id,
                  marketplaceName: marketAction.name,
                });
                if (result) setMarketAction(undefined);
              }}
            >
              确认市场操作
            </button>
            <button className="button small" onClick={() => setMarketAction(undefined)}>
              取消
            </button>
          </div>
        </div>
      )}
      {marketForm && (
        <form
          className="info-card stack"
          onSubmit={async (event) => {
            event.preventDefault();
            if (visible && marketConsent) {
              const result = await action.run('marketplace/add', {
                projectId: project.id,
                source:
                  sourceType === 'project'
                    ? { type: 'project', path: source }
                    : { type: 'git', url: source },
                ...(refName.trim() ? { refName: refName.trim() } : {}),
              });
              if (result) { setSource(''); setRefName(''); setMarketConsent(false); setMarketForm(false); }
            }
          }}
        >
          <label className="field">
            市场类型
            <select
              value={sourceType}
              onChange={(event) => {
                setSourceType(event.target.value);
                setSource('');
                setMarketConsent(false);
              }}
            >
              <option value="project">已注册项目内目录</option>
              <option value="git">HTTPS Git 仓库</option>
            </select>
          </label>
          <label className="field">
            {sourceType === 'project'
              ? '项目内相对路径（留空表示根目录）'
              : '不含凭据的 HTTPS 仓库地址'}
            <input
              value={source}
              onChange={(event) => {
                setSource(event.target.value);
                setMarketConsent(false);
              }}
              maxLength={2048}
              required={sourceType === 'git'}
            />
          </label>
          <label className="field">
            分支或标签（可选）
            <input
              value={refName}
              onChange={(event) => {
                setRefName(event.target.value);
                setMarketConsent(false);
              }}
              maxLength={256}
            />
          </label>
          <label className="check-row">
            <input
              type="checkbox"
              checked={marketConsent}
              onChange={(event) => setMarketConsent(event.target.checked)}
            />
            确认添加所选来源；远程来源会访问该 Git 仓库
          </label>
          <button className="button primary" disabled={action.disabled || !marketConsent}>
            添加所选市场
          </button>
        </form>
      )}
    </section>
  );
}
