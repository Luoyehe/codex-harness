// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createRoot } from 'react-dom/client';
import type { Api } from '../lib/api';
import { ProviderSettings } from '../components/ProviderSettings';
import { useModelCatalogRefresh } from '../hooks/useModelCatalogRefresh';
afterEach(cleanup);

const id = 'b'.repeat(32);
const registry = {
  kind: 'chatgpt', revision: 'a'.repeat(32), models: [], hasApiKey: false, defaultProviderId: 'default',
  connections: [
    { id: 'default', name: 'ChatGPT', kind: 'chatgpt', enabled: true, modelProvider: 'harness_chatgpt', providerAliases: ['openai'], models: [], hasApiKey: false },
    { id, name: 'Coding Plan', kind: 'zhipu-coding', enabled: true, modelProvider: 'harness_' + id, hasApiKey: true,
      model: 'glm-5.3', models: [{ id: 'glm-5.3', defaultEffort: 'max', efforts: ['low', 'high', 'max'] }] },
  ],
};
const fixtureApi = () => ({
  csrf: 'fixture', call: vi.fn(async (method: string) => method === 'system/provider/read' ? registry : { data: [], nextCursor: null }),
  mutate: vi.fn().mockResolvedValue(registry),
}) as unknown as Api;

it.each(['new', 'existing'])('preserves a rapid %s provider selection when the initial registry becomes visible', async target => {
  let deliver!: (value: typeof registry) => void;
  const pending = new Promise<typeof registry>(resolve => { deliver = resolve; });
  const api = { csrf: 'fixture', call: vi.fn((method: string) => method === 'system/provider/read'
    ? pending : Promise.resolve({ data: [], nextCursor: null })), mutate: vi.fn() } as unknown as Api;
  const container = document.createElement('div'); document.body.append(container);
  const root = createRoot(container);
  let clicked = false;
  // Deliver the actual click at first DOM publication, before the passive
  // initial-ID pin. No hook mock, sleeps or repeated clicks hide this ordering.
  const observer = new MutationObserver(() => {
    if (clicked) return;
    const label = target === 'new' ? '添加供应商' : 'Coding Plan';
    const button = [...container.querySelectorAll('button')].find(element => element.textContent === label);
    if (button) { clicked = true; button.click(); }
  });
  observer.observe(container, { childList: true, subtree: true });
  try {
    await act(async () => { root.render(<ProviderSettings api={api} epoch="a" onChanged={() => {}} />); });
    deliver(registry);
    await waitFor(() => expect(clicked).toBe(true));
    await waitFor(() => expect(screen.getByLabelText('供应商')).toHaveProperty('value', target === 'new' ? 'responses' : 'zhipu-coding'));
    expect(screen.getByLabelText('供应商')).toHaveProperty('disabled', target !== 'new');
    expect(api.mutate).not.toHaveBeenCalled();
  } finally { observer.disconnect(); await act(async () => { root.unmount(); }); container.remove(); }
});

it('keeps an existing ChatGPT type fixed while saving its display name', async () => {
  const api = fixtureApi();
  render(<ProviderSettings api={api} epoch="a" onChanged={vi.fn()} accountPanel={<p>共享 ChatGPT 登录</p>} />);
  await screen.findByText('共享 ChatGPT 登录');
  const kind = screen.getByLabelText('供应商');
  expect(kind).toHaveProperty('disabled', true);
  fireEvent.change(kind, { target: { value: 'zhipu-coding' } });
  expect(kind).toHaveProperty('value', 'chatgpt');
  expect(screen.queryByLabelText('API Key')).toBeNull();
  expect(screen.getByText('共享 ChatGPT 登录')).toBeTruthy();
  fireEvent.change(screen.getByLabelText('显示名称'), { target: { value: 'My ChatGPT' } });
  fireEvent.click(screen.getByRole('button', { name: '保存配置' }));
  await waitFor(() => expect(api.mutate).toHaveBeenCalledWith('system/provider/write', expect.objectContaining({
    providerId: 'default', kind: 'chatgpt', name: 'My ChatGPT', expectedRevision: registry.revision,
  })));
});

it('keeps custom endpoint and key management editable without changing its saved type', async () => {
  const api = fixtureApi();
  const current = { ...registry, defaultProviderId: 'custom', connections: [...registry.connections, {
    id: 'custom', name: 'Custom', kind: 'responses', enabled: true, baseUrl: 'https://api.example/v1', hasApiKey: true,
  }] };
  vi.mocked(api.call).mockResolvedValue(current);
  render(<ProviderSettings api={api} epoch="a" onChanged={vi.fn()} />);
  await waitFor(() => expect(screen.getByLabelText('供应商')).toHaveProperty('value', 'responses'));
  expect(screen.getByLabelText('供应商')).toHaveProperty('disabled', true);
  fireEvent.change(screen.getByLabelText('显示名称'), { target: { value: 'Updated custom' } });
  fireEvent.change(screen.getByLabelText('API Base URL'), { target: { value: 'https://other.example/v1' } });
  fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'fixture-new-key' } });
  fireEvent.click(screen.getByRole('button', { name: '保存配置' }));
  await waitFor(() => expect(api.mutate).toHaveBeenCalledWith('system/provider/write', expect.objectContaining({
    providerId: 'custom', kind: 'responses', name: 'Updated custom', baseUrl: 'https://other.example/v1', apiKey: 'fixture-new-key',
  })));
});

it('allows choosing a type only for a new provider and fixes it after creation', async () => {
  const api = fixtureApi(), addedId = 'c'.repeat(32);
  let current: Record<string, unknown> = registry;
  vi.mocked(api.call).mockImplementation(async () => current);
  vi.mocked(api.mutate).mockImplementation(async (_method, params = {}) => {
    current = { ...registry, revision: 'd'.repeat(32), connections: [...registry.connections, {
      id: addedId, name: params.name, kind: params.kind, enabled: true, hasApiKey: true,
    }] };
    return { providerId: addedId, revision: current.revision };
  });
  render(<ProviderSettings api={api} epoch="a" onChanged={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: '添加供应商' }));
  const kind = screen.getByLabelText('供应商');
  await waitFor(() => expect(kind).toHaveProperty('value', 'responses'));
  expect(kind).toHaveProperty('disabled', false);
  fireEvent.change(kind, { target: { value: 'zhipu-coding' } });
  fireEvent.change(screen.getByLabelText('显示名称'), { target: { value: 'Added Coding Plan' } });
  fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'fixture-new-key' } });
  fireEvent.click(screen.getByRole('button', { name: '保存配置' }));
  await screen.findByRole('button', { name: 'Added Coding Plan' });
  await waitFor(() => expect(screen.getByLabelText('供应商')).toHaveProperty('disabled', true));
  expect(screen.getByLabelText('供应商')).toHaveProperty('value', 'zhipu-coding');
  expect(api.mutate).toHaveBeenCalledExactlyOnceWith('system/provider/write', expect.objectContaining({
    expectedRevision: registry.revision, providerId: 'new', kind: 'zhipu-coding', name: 'Added Coding Plan',
  }));
  expect(screen.getByRole('button', { name: 'ChatGPT（默认）' })).toBeTruthy();
});

it('keeps model login beside its saved provider and hides it when the editor switches to an API provider', async () => {
  const api = fixtureApi();
  render(<ProviderSettings api={api} epoch="a" onChanged={vi.fn()} accountPanel={<p>共享 ChatGPT 登录</p>} />);
  await screen.findByText('共享 ChatGPT 登录');
  fireEvent.click(screen.getByRole('button', { name: 'Coding Plan' }));
  await waitFor(() => expect(screen.queryByText('共享 ChatGPT 登录')).toBeNull());
  expect((screen.getByLabelText('默认模型 ID') as HTMLInputElement).value).toBe('glm-5.3');
  expect(screen.getByText('low / high / max', { exact: false })).toBeTruthy();
});

it('saves a Coding Plan with a blank optional model without making the user type an ID', async () => {
  const api = fixtureApi();
  render(<ProviderSettings api={api} epoch="a" onChanged={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Coding Plan' }));
  await waitFor(() => expect((screen.getByLabelText('默认模型 ID') as HTMLInputElement).value).toBe('glm-5.3'));
  fireEvent.change(screen.getByLabelText('默认模型 ID'), { target: { value: '' } });
  fireEvent.click(screen.getByRole('button', { name: '保存配置' }));
  await waitFor(() => expect(api.mutate).toHaveBeenCalledWith('system/provider/write', expect.objectContaining({
    providerId: id, expectedRevision: registry.revision, kind: 'zhipu-coding',
  })));
  const payload = vi.mocked(api.mutate).mock.calls[0]![1];
  expect(payload).not.toHaveProperty('model');
  expect(payload).not.toHaveProperty('apiKey');
});

it('an explicit refresh synchronizes exactly the selected provider', async () => {
  const api = fixtureApi();
  const view = renderHook(() => useModelCatalogRefresh(api, 'harness_' + id));
  await act(async () => { await view.result.current.refresh(); });
  expect(api.mutate).toHaveBeenCalledWith('system/models/refresh', {
    expectedRevision: registry.revision, providerId: id, automatic: true,
  });
});

it('rereads the saved Coding Plan directory and displays newly discovered models without changing the default', async () => {
  const api = fixtureApi();
  const revision = 'c'.repeat(32);
  const updated = { ...registry, revision, connections: registry.connections.map(row => row.id !== id ? row : {
    ...row, models: [...row.models, { id: 'glm-5.4', defaultEffort: 'high', efforts: ['high'] }],
  }) };
  let persisted: typeof registry | typeof updated = registry;
  vi.mocked(api.call).mockImplementation(async method =>
    method === 'system/provider/read' ? persisted : { data: [], nextCursor: null });
  vi.mocked(api.mutate).mockImplementation(async () => {
    persisted = updated;
    // The real compact receipt contains no model rows. Only a fresh read can display the update.
    return { kind: 'zhipu-coding', providerId: id, revision, source: 'provider', applied: true, requiresConfirmation: false };
  });
  const onChanged = vi.fn();
  render(<ProviderSettings api={api} epoch="a" onChanged={onChanged} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Coding Plan' }));
  await screen.findByText('glm-5.3', { selector: 'li strong' });
  expect(screen.queryByText('glm-5.4', { selector: 'li strong' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '发现模型' }));
  await screen.findByText('glm-5.4', { selector: 'li strong' });
  expect(screen.getByText('glm-5.3', { selector: 'li strong' })).toBeTruthy();
  expect(screen.getByLabelText('默认模型 ID')).toHaveProperty('value', 'glm-5.3');
  expect(screen.getByRole('button', { name: 'Coding Plan' }).getAttribute('aria-pressed')).toBe('true');
  expect(api.mutate).toHaveBeenCalledExactlyOnceWith('system/models/refresh', {
    expectedRevision: registry.revision, providerId: id, automatic: true,
  });
  expect(vi.mocked(api.call).mock.calls.filter(([method]) => method === 'system/provider/read')).toHaveLength(2);
  expect(onChanged).toHaveBeenCalledOnce();
});

it('does not revive an old directory write after leaving and returning to the same provider', async () => {
  let finish!: (value: typeof registry) => void;
  const api = fixtureApi();
  vi.mocked(api.call).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const view = renderHook(({ provider }) => useModelCatalogRefresh(api, provider), { initialProps: { provider: 'harness_' + id } });
  let pending!: Promise<void>;
  act(() => { pending = view.result.current.refresh(); });
  view.rerender({ provider: 'harness_chatgpt' });
  view.rerender({ provider: 'harness_' + id });
  await act(async () => { finish(registry); await pending; });
  expect(api.mutate).not.toHaveBeenCalled();
});

it('refreshing a logged-in native provider does not restart or rewrite provider configuration', async () => {
  const api = fixtureApi();
  const view = renderHook(() => useModelCatalogRefresh(api, 'harness_chatgpt'));
  await act(async () => { await view.result.current.refresh(); });
  expect(api.mutate).not.toHaveBeenCalled();
});

it('recognizes a historical ChatGPT provider alias during directory refresh', async () => {
  const api = fixtureApi();
  const view = renderHook(() => useModelCatalogRefresh(api, 'openai'));
  await act(async () => { await view.result.current.refresh(); });
  expect(view.result.current.error).toBe('');
  expect(api.mutate).not.toHaveBeenCalled();
});
