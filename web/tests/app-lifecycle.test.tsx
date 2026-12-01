import { IDBObjectStore } from 'fake-indexeddb';
// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { enabledButton } from './enabled-button';
import { readFileSync } from 'node:fs';
import { Api, RpcError } from '../lib/api';
import * as operationStorage from '../lib/operations';
import { App } from '../App';
import { LiveThreadList } from '../../src/runtime/live-thread-list';
import { createOperation, listOperations, updateOperation } from '../lib/operations';
import { emptyDraft, readDraft, writeDraft } from '../lib/drafts';
const terminalLifecycle = vi.hoisted(() => ({ opens: 0, disposals: 0 }));
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    rows = 24;
    cols = 80;
    loadAddon() {}
    open() {
      terminalLifecycle.opens++;
    }
    clear() {}
    dispose() {
      terminalLifecycle.disposals++;
    }
    resize() {}
    write() {}
    writeln() {}
    focus() {}
    onData() {
      return { dispose() {} };
    }
  },
}));
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    proposeDimensions() {
      return { rows: 24, cols: 80 };
    }
  },
}));

type Socket = {
  onopen: () => void;
  onclose: () => void;
  onmessage: (event: { data: string }) => void;
  close: () => void;
};
let settleMutations = async () => {};
async function loadedModelPicker() {
  const trigger = await screen.findByLabelText('选择模型与思考强度');
  // The summary derives from the loaded thread settings, not just catalog
  // arrival. Keep the original fixture's session-readiness synchronization.
  await waitFor(() => expect(trigger.textContent).toContain('fixture-model'), { timeout: 5000 });
  fireEvent.click(trigger);
  await screen.findByRole('option', { name: 'fixture-model' });
  await screen.findByRole('option', { name: '沿用会话模型' });
  await waitFor(() => expect((screen.getByRole('combobox', { name: '思考强度' }) as HTMLSelectElement).disabled).toBe(false));
  fireEvent.click(trigger);
}
beforeEach(() => {
  const mutations = vi.spyOn(Api.prototype, 'beginMutation');
  settleMutations = async () => {
    await Promise.allSettled(mutations.mock.results.flatMap(result =>
      result.type === 'return' ? [result.value.result] : []));
  };
  localStorage.clear();
  sessionStorage.clear();
  history.replaceState({}, '', '/?thread=t');
  sessionStorage.setItem('harness.project', 'p');
  Element.prototype.scrollIntoView = vi.fn();
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
  terminalLifecycle.opens = 0;
  terminalLifecycle.disposals = 0;
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
});
afterEach(async () => {
  await act(settleMutations);
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
async function fixture(
  initialArchived = false,
  requiresResume = false,
  attachmentRead = async (): Promise<unknown> => ({
    attachmentId: 'a',
    size: 5,
    base64: 'aGVsbG8=',
    mimeType: 'text/plain',
    name: 'fixture.txt',
  }),
  initialAuthenticated = true,
  override?: (call: { method: string; params: Record<string, unknown>; operationId?: string }) => unknown,
  safeAutoLoad = false,
  waitForModel = true,
) {
  const sockets: Socket[] = [],
    calls: { method: string; params: Record<string, unknown>; operationId?: string }[] = [];
  let valid = initialAuthenticated,
    access = true,
    archived = initialArchived,
    sequence = 1,
    loaded = !requiresResume;
  vi.stubGlobal(
    'WebSocket',
    class {
      onopen = () => {};
      onclose = () => {};
      onmessage = (_e: { data: string }) => {};
      close() {}
      constructor() {
        sockets.push(this);
      }
    },
  );
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      const ok = (value: unknown) => ({
        ok: true,
        status: 200,
        json: async () => (url === '/api/session' ? value : { ok: true, result: value }),
      });
      if (!access)
        return { ok: false, status: 401, json: async () => ({ message: 'Unauthorized' }) };
      if (url === '/api/session') {
        if (init?.method === 'POST') {
          valid = true;
          sequence++;
        }
        return ok({ authenticated: valid, operationRecoveryProtocol: 2, ...(valid ? { csrf: `session-${sequence}` } : {}) });
      }
      if (!valid)
        return {
          ok: false,
          status: 401,
          json: async () => ({ ok: false, error: { code: 'unauthorized' } }),
        };
      const request = JSON.parse(String(init?.body));
      calls.push(request);
      const overridden = await override?.(request);
      if (overridden instanceof RpcError) return { ok: true, status: 200,
        json: async () => ({ ok: false, error: { code: overridden.code, message: overridden.message, delivery: overridden.delivery } }) };
      if (overridden !== undefined) return ok(overridden);
      const thread = { id: 't', name: 'Current thread', cwd: '/p', modelProvider: 'harness_fixture', status: { type: 'idle' } };
      switch (request.method) {
        case 'project/list':
          return ok({ data: [{ id: 'p', name: 'Project', path: '/p' }] });
        case 'thread/list':
          return ok({
            data: request.params.archived === archived ? [thread] : [],
            nextCursor: null,
          });
        case 'model/list':
          return ok({ data: [{ id: 'fixture-model', model: 'fixture-model', modelProvider: 'harness_fixture', displayName: 'fixture-model',
            supportedReasoningEfforts: [{ reasoningEffort: 'medium' }], defaultReasoningEffort: 'medium' }], nextCursor: null });
        case 'system/provider/read':
          return ok({ revision: 'provider-fixture', defaultProviderId: 'fixture-provider', profiles: [], connections: [{
            id: 'fixture-provider', name: 'Fixture', kind: 'chatgpt-gateway', enabled: true,
            modelProvider: 'harness_fixture', model: 'fixture-model', baseUrl: 'https://example.invalid/codex',
            gatewayOAuth: { authorizationUrl: 'https://example.invalid/authorize', tokenUrl: 'https://example.invalid/token',
              clientId: 'fixture-public-client', cookieName: 'fixture-cookie' },
          }] });
        case 'thread/read':
          return ok({ thread });
        case 'thread/history':
          return ok({
            turns: [],
            timeline: [],
            turnsComplete: true,
            timelineComplete: true,
            historyVersion: 0,
            activeRealtimeSessionAtPageStart: null,
            complete: true,
            nextCursor: null,
          });
        case 'thread/session':
          return ok(
            loaded
              ? { requiresResume: false, thread, model: 'fixture-model', modelProvider: 'harness_fixture' }
              : { requiresResume: true, requiresContinuationConfirmation: !safeAutoLoad },
          );
        case 'thread/resume':
          loaded = true;
          return ok({ thread, model: 'fixture-model' });
        case 'collaborationMode/list':
          return ok({ data: [] });
        case 'thread/realtime/listVoices':
          return ok({ voices: { v1: [], v2: [], v3: [] } });
        case 'process/list':
        case 'environment/list':
          return ok({ data: [] });
        case 'thread/backgroundTerminals/list':
          return ok({ data: [], nextCursor: null });
        case 'workspace/list':
          return ok({ path: '', entries: [], truncated: false });
        case 'remoteControl/status/read':
          return ok({
            status: 'connected',
            serverName: 'fixture',
            installationId: 'fixture',
            environmentId: 'native-env',
          });
        case 'remoteControl/client/list':
          return ok({ data: [], nextCursor: null });
        case 'remoteControl/pairing/start':
          return ok({
            pairingId: 'fixture-pair',
            environmentId: 'native-env',
            expiresAt: Date.now() + 10000,
          });
        case 'remoteControl/pairing/read':
          return ok({
            pairingId: 'fixture-pair',
            environmentId: 'native-env',
            pairingCode: 'owner-only-fixture-code',
            manualPairingCode: null,
            expiresAt: Date.now() + 10000,
          });
        case 'account/read':
          return ok({ account: null });
        case 'account/rateLimits':
          return ok({});
        case 'account/resetCredit/preview':
          return ok({ previewHash: 'fixture', accountId: null, redeemable: false, summary: null });
        case 'account/gatewayOAuth/read':
          return ok({
            providerId: 'fixture-provider',
            providerName: 'Fixture',
            required: true,
            status: 'notReady',
            error: null,
          });
        case 'account/gatewayOAuth/login':
          return ok({ handoffId: 'fixture-handoff' });
        case 'account/gatewayOAuth/handoff':
          return ok({
            status: 'pending',
            authUrl: 'https://example.invalid/fixture-authorization',
            expiresAt: Date.now() + 10000,
          });
        case 'prompt/list':
          return ok({ prompts: [] });
        case 'operation/read':
          return ok({ operationId: request.params.operationId, state: 'unknown' });
        case 'thread/archive':
          archived = true;
          return ok({});
        case 'thread/unarchive':
          archived = false;
          return ok({});
        case 'defaults/read':
          return ok({});
        case 'attachment/read':
          return ok(await attachmentRead());
        default:
          throw new Error(`Unexpected fixture RPC ${request.method}`);
      }
    }),
  );
  render(<App />);
  if (!initialAuthenticated) {
    fireEvent.change(await screen.findByLabelText('用户名'), { target: { value: 'admin' } });
    fireEvent.change(screen.getByLabelText('密码'), { target: { value: 'storage-fixture-only' } });
    fireEvent.click(screen.getByRole('button', { name: '进入工作台 →' }));
  }
  await waitFor(() => expect(sockets.length).toBe(1));
  const state = (connected: boolean, socket = sockets.at(-1)!) =>
    socket.onmessage({
      data: JSON.stringify({
        type: 'state',
        data: {
          connected,
          epoch: 'same-worker',
          activity: { unknown: !connected, activeThreads: [], pendingStarts: 0, terminals: 0 },
          maintenance: false,
        },
      }),
    });
  await act(async () => {
    sockets[0]!.onopen();
    state(true);
  });
  if (requiresResume) {
    await waitFor(() => expect(Boolean(screen.queryByRole('button', { name: '加载并继续（可能恢复待执行任务）' }) ||
      screen.queryByRole('button', { name: '重新读取会话' }) ||
      screen.queryByLabelText('选择模型与思考强度')?.textContent?.includes('fixture-model'))).toBe(true));
  }
  if (waitForModel && !screen.queryByRole('button', { name: '加载并继续（可能恢复待执行任务）' }) &&
      !screen.queryByRole('button', { name: '重新读取会话' })) await loadedModelPicker();
  return {
    sockets,
    calls,
    state,
    expire: () => {
      valid = false;
    },
    expireAccess: () => {
      access = false;
    },
    restoreAccess: () => {
      access = true;
    },
    count: (method: string) => calls.filter((call) => call.method === method).length,
  };
}
it.each([
  ['sessionStorage', 'getter'],
  ['sessionStorage', 'read'],
  ['sessionStorage', 'write'],
  ['localStorage', 'getter'],
  ['localStorage', 'read'],
  ['localStorage', 'write'],
] as const)('keeps real App login and read-only navigation available when %s %s fails', async (name, failure) => {
  const storage = window[name];
  if (failure === 'getter') {
    vi.spyOn(window, name, 'get').mockImplementation(() => {
      throw new DOMException(`${name} unavailable`, 'SecurityError');
    });
  } else if (failure === 'read') {
    const original = Storage.prototype.getItem;
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, key) {
      if (this === storage) throw new DOMException(`${name} unreadable`, 'SecurityError');
      return original.call(this, key);
    });
  } else {
    const original = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (this === storage) throw new DOMException(`${name} unwritable`, 'QuotaExceededError');
      return original.call(this, key, value);
    });
  }
  const f = await fixture(false, false, undefined, false);
  expect(screen.queryByText('工作台暂时无法打开')).toBeNull();
  expect(screen.queryByLabelText('密码')).toBeNull();
  const before = f.count('thread/list');
  fireEvent.click(screen.getByRole('button', { name: '刷新会话列表' }));
  await waitFor(() => expect(f.count('thread/list')).toBeGreaterThan(before));
  expect(f.calls.some((call) => call.method === 'thread/read')).toBe(true);
  expect(f.calls.some((call) => call.operationId)).toBe(false);
  expect(vi.mocked(fetch).mock.calls.filter(([url, init]) => url === '/api/session' && init?.method === 'POST')).toHaveLength(1);
});
it('keeps the real App readable but sends no mutation when operation intent persistence fails', async () => {
  const f = await fixture(false, false, undefined, false), failedIntent = vi.fn();
  vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(() => {
    failedIntent(); throw new DOMException('operation intent unavailable', 'QuotaExceededError');
  });
  fireEvent.change(screen.getByRole('textbox', { name: '给 Codex 的消息' }), {
    target: { value: 'retain this unsent draft' },
  });
  const send = screen.getByRole('button', { name: '发送消息' });
  await waitFor(() => expect((send as HTMLButtonElement).disabled).toBe(false));
  const before = vi.mocked(fetch).mock.calls.length;
  fireEvent.click(send);
  await waitFor(() => expect(failedIntent).toHaveBeenCalledOnce());
  expect(screen.getByText(/operation intent unavailable|请求未完成，请重试读取状态。/)).toBeTruthy();
  expect(vi.mocked(fetch).mock.calls).toHaveLength(before);
  expect(f.count('turn/start')).toBe(0);
  expect(readDraft('t').text).toBe('retain this unsent draft');
  vi.restoreAllMocks();
  await act(async () => {});
  expect(f.count('turn/start')).toBe(0);
  const reads = f.count('thread/list');
  fireEvent.click(screen.getByRole('button', { name: '刷新会话列表' }));
  await waitFor(() => expect(f.count('thread/list')).toBeGreaterThan(reads));
  expect(f.count('turn/start')).toBe(0);
});
it('requires explicit continuation before loading a stored thread that may resume native queued work', async () => {
  const f = await fixture(false, true);
  await waitFor(() =>
    expect(
      (
        screen.getByRole('button', {
          name: '加载并继续（可能恢复待执行任务）',
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(false),
  );
  expect(f.count('thread/resume')).toBe(0);
  fireEvent.change(screen.getByRole('textbox', { name: '给 Codex 的消息' }), {
    target: { value: 'Waiting draft' },
  });
  expect((screen.getByRole('button', { name: '发送消息' }) as HTMLButtonElement).disabled).toBe(
    true,
  );
  fireEvent.click(screen.getByRole('button', { name: '加载并继续（可能恢复待执行任务）' }));
  await loadedModelPicker();
  expect(f.count('thread/resume')).toBe(1);
  expect(f.count('turn/start')).toBe(0);
  expect(
    (screen.getByRole('textbox', { name: '给 Codex 的消息' }) as HTMLTextAreaElement).value,
  ).toBe('Waiting draft');
});
it('automatically loads an ordinary stored conversation without sending or interrupting work', async () => {
  writeDraft({ ...emptyDraft('t'), text: 'kept while loading' });
  const f = await fixture(false, true, undefined, true, undefined, true);
  await loadedModelPicker();
  expect(f.calls.filter(call => call.method === 'thread/resume')).toHaveLength(1);
  expect(f.calls.find(call => call.method === 'thread/resume')?.params).toEqual({ threadId: 't', automatic: true });
  expect(f.count('turn/start')).toBe(0);
  expect(f.count('turn/interrupt')).toBe(0);
  expect(screen.queryByRole('button', { name: '加载并继续（可能恢复待执行任务）' })).toBeNull();
  expect(screen.getByRole('textbox', { name: '给 Codex 的消息' })).toHaveProperty('value', 'kept while loading');
  await act(async () => { f.state(true); });
  expect(f.count('thread/resume')).toBe(1);
});
it('offers explicit continuation when queued work appears after the automatic-load check', async () => {
  const f = await fixture(false, true, undefined, true, call => call.method === 'thread/resume' && call.params.automatic === true
    ? new RpcError('新增待执行任务，需要确认继续。', 'continuation_confirmation_required', 'not_sent') : undefined, true);
  const confirm = await screen.findByRole('button', { name: '加载并继续（可能恢复待执行任务）' });
  expect(f.calls.filter(call => call.method === 'thread/resume').map(call => call.params)).toEqual([{ threadId: 't', automatic: true }]);
  fireEvent.click(await enabledButton({ name: '加载并继续（可能恢复待执行任务）' }));
  await loadedModelPicker();
  expect(f.calls.filter(call => call.method === 'thread/resume').map(call => call.params)).toEqual([
    { threadId: 't', automatic: true }, { threadId: 't' },
  ]);
  expect(confirm.isConnected).toBe(false);
  expect(f.count('turn/start')).toBe(0);
});
it('keeps a removed-provider chat readable and explains why conversion needs its original provider restored', async () => {
  writeDraft({ ...emptyDraft('t'), text: 'keep the existing chat draft' });
  const f = await fixture(false, true, undefined, true, call => call.method === 'thread/resume'
    ? new RpcError('原供应商已停用，请恢复配置后加载。', 'provider_disabled', 'not_sent') : call.method === 'thread/read'
      ? { thread: { id: 't', name: 'Current thread', cwd: '/p', modelProvider: 'removed-provider', status: { type: 'notLoaded' } } }
      : undefined, true);
  await screen.findByText('原供应商已停用，请恢复配置后加载。');
  fireEvent.click(screen.getByLabelText('选择模型与思考强度'));
  expect(screen.getByRole('combobox', { name: '模型' }).matches(':disabled')).toBe(true);
  expect(screen.queryByRole('option', { name: 'fixture-model' })).toBeNull();
  fireEvent.click(screen.getByLabelText('会话操作'));
  fireEvent.click(screen.getByRole('button', { name: '切换供应商 / 转换会话' }));
  await screen.findByText(/若原供应商已停用或删除，请先恢复其配置/);
  expect(screen.getByRole('button', { name: '继续（1\/2）' }).matches(':disabled')).toBe(true);
  expect(f.count('thread/resume')).toBe(1); expect(f.count('thread/convert')).toBe(0);
  expect(f.count('turn/start')).toBe(0); expect(f.count('conversation/start')).toBe(0);
  expect(readDraft('t').text).toBe('keep the existing chat draft');
});
it('closes the action menu and gives each tool the main region while retaining pending answers', async ({ onTestFinished }) => {
  const style = document.createElement('style');
  style.textContent = readFileSync('web/styles.css', 'utf8');
  document.head.append(style);
  onTestFinished(() => style.remove());
  const f = await fixture();
  await act(async () =>
    f.sockets[0]!.onmessage({
      data: JSON.stringify({
        type: 'prompt',
        data: {
          promptId: 'question',
          threadId: 't',
          method: 'item/tool/requestUserInput',
          params: {
            threadId: 't',
            questions: [{ id: 'q', header: 'Context', question: 'Keep this answer' }],
          },
        },
      }),
    }),
  );
  const answer = await screen.findByLabelText('Context：答案');
  fireEvent.change(answer, { target: { value: 'Unsubmitted human answer' } });
  const menu = screen.getByLabelText('会话操作').closest('details')!;
  fireEvent.click(screen.getByLabelText('会话操作'));
  fireEvent.click(screen.getByRole('button', { name: '下一步建议' }));
  const heading = await screen.findByRole('heading', { name: '下一步建议' });
  await waitFor(() => expect(document.activeElement).toBe(heading));
  expect(getComputedStyle(heading).outline).toBe('none');
  expect(menu.open).toBe(false);
  expect(document.querySelector('.conversation-scroll')).toBeNull();
  expect(screen.queryByRole('textbox', { name: '给 Codex 的消息' })).toBeNull();
  expect(screen.getByText('1 项请求等待你的决定')).toBeTruthy();
  expect(screen.queryByLabelText('Context：答案')?.closest('[hidden]')).toBeTruthy();
  expect((answer as HTMLInputElement).value).toBe('Unsubmitted human answer');
  fireEvent.click(screen.getByRole('button', { name: '处理待答请求' }));
  await waitFor(() =>
    expect(document.activeElement).toBe(document.querySelector('.workspace-body[data-panel=chat]')),
  );
  expect(getComputedStyle(document.activeElement!).outline).toBe('none');
  expect((screen.getByLabelText('Context：答案') as HTMLInputElement).value).toBe(
    'Unsubmitted human answer',
  );
  fireEvent.click(screen.getByLabelText('会话操作'));
  fireEvent.click(screen.getByRole('button', { name: '查看修改 diff' }));
  await waitFor(() =>
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: '当前回合修改' })),
  );
  expect(menu.open).toBe(false);
  expect(document.querySelector('.conversation-scroll')).toBeNull();
  fireEvent.click(screen.getByLabelText('会话操作'));
  fireEvent.keyDown(menu, { key: 'Escape' });
  expect(menu.open).toBe(false);
  expect(document.activeElement).toBe(screen.getByLabelText('会话操作'));
  expect(f.count('thread/prediction/request')).toBe(0);
  expect(f.count('prompt/answer')).toBe(0);
});
it('provides one common return without pending approvals and preserves owned tool mounts', async () => {
  const f = await fixture();
  const back = () => screen.getByRole('button', { name: '← 返回聊天' });
  expect(screen.queryByRole('navigation', { name: '工具视图导航' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '打开命令进程' }));
  await screen.findByRole('heading', { name: '直接执行命令' });
  fireEvent.click(screen.getByText('启动命令', { selector: 'summary' }));
  const command = screen.getByRole('textbox', { name: /命令参数/ });
  fireEvent.change(command, { target: { value: 'example\n--inspect' } });
  expect(screen.getAllByRole('button', { name: /返回聊天|返回会话/ })).toHaveLength(1);
  fireEvent.click(back());
  await waitFor(() =>
    expect(document.activeElement).toBe(document.querySelector('.workspace-body[data-panel=chat]')),
  );
  expect(command.isConnected).toBe(true);
  expect(command.closest('[hidden]')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '打开命令进程' }));
  expect(screen.getByRole('textbox', { name: /命令参数/ })).toBe(command);
  expect((command as HTMLTextAreaElement).value).toBe('example\n--inspect');
  fireEvent.click(back());
  fireEvent.click(screen.getByLabelText('会话操作'));
  fireEvent.click(screen.getByRole('button', { name: '实时语音与文字' }));
  const voice = await screen.findByRole('heading', { name: '实时语音' });
  fireEvent.click(back());
  expect(voice.isConnected).toBe(true);
  expect(voice.closest('[hidden]')).toBeTruthy();
  fireEvent.click(screen.getByLabelText('打开官方云任务界面'));
  await act(async () => { await import('../components/TerminalPanel'); });
  const terminal = await screen.findByLabelText('交互终端');
  expect(terminalLifecycle.opens).toBe(1);
  expect(screen.getAllByRole('button', { name: /返回聊天|返回会话/ })).toHaveLength(1);
  fireEvent.click(back());
  expect(terminal.isConnected).toBe(true);
  expect(terminalLifecycle.disposals).toBe(0);
  fireEvent.click(screen.getByLabelText('打开官方云任务界面'));
  expect(screen.getByLabelText('交互终端')).toBe(terminal);
  expect(terminalLifecycle.opens).toBe(1);
  fireEvent.click(back());
  for (const action of ['下一步建议', '会话命令与后台终端', '查看修改 diff']) {
    fireEvent.click(screen.getByLabelText('会话操作'));
    fireEvent.click(screen.getByRole('button', { name: action }));
    expect(screen.getAllByRole('button', { name: /返回聊天|返回会话/ })).toHaveLength(1);
    fireEvent.click(back());
  }
  fireEvent.click(screen.getByRole('button', { name: '打开项目文件' }));
  expect(back()).toBeTruthy();
  fireEvent.click(back());
  expect(f.count('process/kill')).toBe(0);
  expect(f.count('thread/realtime/stop')).toBe(0);
  expect(f.count('terminal/close')).toBe(0);
  expect(f.count('terminal/open')).toBe(0);
  expect(f.count('process/spawn')).toBe(0);
});
it('recovers outer access authentication explicitly without losing a memory-only draft or replaying writes', async () => {
  const f = await fixture(),
    original = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
    if (key.startsWith('harness.draft.')) throw new DOMException('quota');
    return original.call(this, key, value);
  });
  fireEvent.change(screen.getByRole('textbox', { name: '给 Codex 的消息' }), {
    target: { value: 'preserve this page in memory' },
  });
  f.expireAccess();
  fireEvent.click(screen.getByRole('button', { name: '刷新会话列表' }));
  const link = await screen.findByRole('link', { name: '在新标签页完成访问认证 ↗' });
  expect(link.getAttribute('href')).toBe(location.href);
  expect(link.getAttribute('target')).toBe('_blank');
  expect(screen.queryByLabelText('密码')).toBeNull();
  f.restoreAccess();
  fireEvent.click(screen.getByRole('button', { name: '重新检查登录' }));
  await waitFor(() => expect(f.sockets).toHaveLength(2));
  await act(async () => {
    f.sockets[1]!.onopen();
    f.state(true);
  });
  expect(
    (screen.getByRole('textbox', { name: '给 Codex 的消息' }) as HTMLTextAreaElement).value,
  ).toBe('preserve this page in memory');
  expect(f.count('turn/start')).toBe(0);
  expect(f.count('conversation/start')).toBe(0);
});
it('unmounts modal ownership on access expiry and does not reopen it after renewal', async () => {
  const op = (await createOperation('turn/start', { threadId: 'other' }));
  (await updateOperation(op.id, 'unknown'));
  const f = await fixture();
  fireEvent.change(screen.getByRole('textbox', { name: '给 Codex 的消息' }), {
    target: { value: 'draft under settings' },
  });
  fireEvent.click(screen.getByRole('button', { name: '打开设置' }));
  expect(screen.getByRole('dialog', { name: '设置' })).toBeTruthy();
  // Module loading is a prerequisite, not a one-second DOM-query deadline.
  // Keep the actual deferred loader and Settings implementation in this test.
  await act(async () => { await import('../components/Settings'); });
  const serviceManagement = await screen.findByRole('button', { name: '服务管理' });
  f.expireAccess();
  fireEvent.click(serviceManagement);
  await screen.findByRole('button', { name: '重新检查登录' });
  expect(document.querySelector('dialog')).toBeNull();
  f.restoreAccess();
  fireEvent.click(screen.getByRole('button', { name: '重新检查登录' }));
  await waitFor(() => expect(f.sockets).toHaveLength(2));
  await act(async () => {
    f.sockets[1]!.onopen();
    f.state(true);
  });
  expect(document.querySelector('dialog')).toBeNull();
  expect(
    (screen.getByRole('textbox', { name: '给 Codex 的消息' }) as HTMLTextAreaElement).value,
  ).toBe('draft under settings');
  expect((await listOperations()).find((saved) => saved.id === op.id)?.state).toBe('unknown');
  expect(f.count('turn/start')).toBe(0);
  expect(f.count('conversation/start')).toBe(0);
});
it('renews authentication without losing a draft or replaying an unresolved write', async () => {
  const op = (await createOperation('turn/start', { threadId: 'other' }));
  (await updateOperation(op.id, 'unknown'));
  const f = await fixture();
  fireEvent.change(screen.getByRole('textbox', { name: '给 Codex 的消息' }), {
    target: { value: 'draft survives login' },
  });
  f.expire();
  await act(async () => f.sockets[0]!.onclose());
  expect(await screen.findByLabelText('密码')).toBeTruthy();
  expect(readDraft('t').text).toBe('draft survives login');
  fireEvent.change(screen.getByLabelText('密码'), {
    target: { value: 'local-fixture-only' },
  });
  fireEvent.change(screen.getByLabelText('用户名'), { target: { value: 'admin' } });
  fireEvent.click(screen.getByRole('button', { name: '进入工作台 →' }));
  await waitFor(() => expect(f.sockets).toHaveLength(2));
  await act(async () => {
    f.sockets[1]!.onopen();
    f.state(true);
  });
  expect(
    (screen.getByRole('textbox', { name: '给 Codex 的消息' }) as HTMLTextAreaElement).value,
  ).toBe('draft survives login');
  expect((await listOperations()).find((saved) => saved.id === op.id)?.state).toBe('unknown');
  expect(f.count('turn/start')).toBe(0);
  expect(f.count('conversation/start')).toBe(0);
});
it.each(['open', 'pending'])(
  'suspends a %s attachment preview across authentication loss without losing its draft or receipt',
  async (state) => {
    URL.createObjectURL = vi.fn(() => 'blob:attachment');
    URL.revokeObjectURL = vi.fn();
    writeDraft({
      ...emptyDraft('t'),
      text: 'draft beneath preview',
      attachments: [{ attachmentId: 'a', name: 'fixture.txt', size: 5, mimeType: 'text/plain' }],
    });
    const op = (await createOperation('turn/start', { threadId: 'other' }));
    (await updateOperation(op.id, 'unknown'));
    let resolve!: (result: unknown) => void;
    const response = {
      attachmentId: 'a',
      size: 5,
      base64: 'aGVsbG8=',
      mimeType: 'text/plain',
      name: 'fixture.txt',
    };
    const read =
      state === 'open'
        ? Promise.resolve(response)
        : new Promise((done) => {
            resolve = done;
          });
    const f = await fixture(false, false, () => read);
    fireEvent.click(screen.getByRole('button', { name: '▧ fixture.txt' }));
    if (state === 'open')
      expect(
        ((await screen.findByRole('dialog', { name: 'fixture.txt' })) as HTMLDialogElement).open,
      ).toBe(true);
    else await waitFor(() => expect(f.count('attachment/read')).toBe(1));
    f.expire();
    await act(async () => f.sockets[0]!.onclose());
    const password = await screen.findByLabelText('密码');
    if (state === 'pending') await act(async () => resolve(response));
    expect(document.querySelector('dialog')?.open).toBe(false);
    password.focus();
    expect(document.activeElement).toBe(password);
    expect(fireEvent.keyDown(password, { key: 'Tab' })).toBe(true);
    fireEvent.change(password, { target: { value: 'local-fixture-only' } });
    fireEvent.change(screen.getByLabelText('用户名'), { target: { value: 'admin' } });
  fireEvent.click(screen.getByRole('button', { name: '进入工作台 →' }));
    await waitFor(() => expect(f.sockets).toHaveLength(2));
    await act(async () => {
      f.sockets[1]!.onopen();
      f.state(true);
    });
    expect(
      ((await screen.findByRole('dialog', { name: 'fixture.txt' })) as HTMLDialogElement).open,
    ).toBe(true);
    expect(
      (screen.getByRole('textbox', { name: '给 Codex 的消息' }) as HTMLTextAreaElement).value,
    ).toBe('draft beneath preview');
    expect(readDraft('t').attachments).toHaveLength(1);
    expect((await listOperations()).find((saved) => saved.id === op.id)?.state).toBe('unknown');
    expect(f.count('turn/start')).toBe(0);
    expect(f.count('conversation/start')).toBe(0);
    expect(f.count('attachment/read')).toBe(1);
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '关闭对话框' }));
    expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:attachment');
  },
);
it('keeps an in-memory draft visible after renewal even when browser draft storage is unavailable', async () => {
  const f = await fixture(),
    original = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
    if (key.startsWith('harness.draft.')) throw new DOMException('quota');
    return original.call(this, key, value);
  });
  fireEvent.change(screen.getByRole('textbox', { name: '给 Codex 的消息' }), {
    target: { value: 'memory-only draft' },
  });
  f.expire();
  await act(async () => f.sockets[0]!.onclose());
  fireEvent.change(await screen.findByLabelText('密码'), {
    target: { value: 'local-fixture-only' },
  });
  fireEvent.change(screen.getByLabelText('用户名'), { target: { value: 'admin' } });
  fireEvent.click(screen.getByRole('button', { name: '进入工作台 →' }));
  await waitFor(() => expect(f.sockets).toHaveLength(2));
  await act(async () => {
    f.sockets[1]!.onopen();
    f.state(true);
  });
  expect(
    (screen.getByRole('textbox', { name: '给 Codex 的消息' }) as HTMLTextAreaElement).value,
  ).toBe('memory-only draft');
  expect(f.count('turn/start')).toBe(0);
});
it('refreshes connection-sensitive resources once on same-epoch recovery without replaying writes', async () => {
  const f = await fixture();
  const methods = [
    'project/list',
    'thread/list',
    'model/list',
    'thread/read',
    'thread/history',
    'thread/session',
    'prompt/list',
  ];
  const before = methods.map(f.count);
  await act(async () => f.state(false));
  await act(async () => f.state(true));
  await waitFor(() =>
    methods.forEach((method, index) => expect(f.count(method)).toBeGreaterThan(before[index]!)),
  );
  await act(async () => {});
  const after = methods.map(f.count);
  await act(async () => {
    f.state(true);
    f.state(true);
  });
  expect(methods.map(f.count)).toEqual(after);
  expect(f.count('turn/start')).toBe(0);
});
it('refreshes pure session state after native settings and unload notifications without hidden resume', async () => {
  const f = await fixture(),
    before = f.count('thread/session');
  await act(async () =>
    f.sockets.at(-1)!.onmessage({
      data: JSON.stringify({
        type: 'notification',
        data: {
          method: 'thread/settings/updated',
          params: { threadId: 't', threadSettings: {} },
        },
      }),
    }),
  );
  await waitFor(() => expect(f.count('thread/session')).toBeGreaterThan(before));
  const updated = f.count('thread/session');
  await act(async () =>
    f.sockets.at(-1)!.onmessage({
      data: JSON.stringify({
        type: 'notification',
        data: {
          method: 'thread/status/changed',
          params: { threadId: 't', status: { type: 'notLoaded' } },
        },
      }),
    }),
  );
  await waitFor(() => expect(f.count('thread/session')).toBeGreaterThan(updated));
  expect(f.count('thread/resume')).toBe(0);
});
it('keeps a selected conversation archive action independent of the sidebar filter', async () => {
  const f = await fixture();
  fireEvent.click(screen.getByRole('button', { name: '已归档' }));
  await waitFor(() =>
    expect(f.calls.filter((call) => call.method === 'thread/list').at(-1)?.params.archived).toBe(
      true,
    ),
  );
  fireEvent.click(screen.getByLabelText('会话操作'));
  expect(screen.queryByRole('button', { name: '恢复会话' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '归档会话' }));
  await waitFor(() => expect(f.count('thread/archive')).toBe(1));
  expect(f.count('thread/unarchive')).toBe(0);
});
it('updates the sidebar when a newly created thread becomes indexed and is later renamed or deleted elsewhere', async () => {
  let rows: { id: string; name: string; cwd: string }[] = [];
  const f = await fixture(false, false, undefined, true, call =>
    call.method === 'thread/list' ? { data: [...rows], nextCursor: null } : undefined);
  const list = () => within(screen.getByRole('navigation', { name: 'Project的会话' }));
  expect(list().queryByRole('button', { name: 'New indexed thread' })).toBeNull();
  const notify = async (method: string) => act(async () => f.sockets.at(-1)!.onmessage({ data: JSON.stringify({
    type: 'notification', data: { method, params: { threadId: 'elsewhere', turn: { id: 'turn', status: 'completed', items: [] } } },
  }) }));
  // The initial thread event may precede native index persistence. Turn completion
  // must invalidate the empty snapshot, without a manual refresh or navigation.
  await notify('thread/started');
  await waitFor(() => expect(f.count('thread/list')).toBeGreaterThan(1));
  rows = [{ id: 'elsewhere', name: 'New indexed thread', cwd: '/p' }];
  await notify('turn/completed');
  await waitFor(() => expect(list().getByRole('button', { name: 'New indexed thread' })).toBeTruthy());
  rows = [{ ...rows[0]!, name: 'Renamed elsewhere' }];
  await notify('thread/name/updated');
  await waitFor(() => expect(list().getByRole('button', { name: 'Renamed elsewhere' })).toBeTruthy());
  rows = []; await notify('thread/deleted');
  await waitFor(() => expect(list().queryByRole('button', { name: 'Renamed elsewhere' })).toBeNull());
  expect(f.count('turn/start')).toBe(0);
});
it('orders unindexed and indexed project activity across pages and live refreshes in the sidebar', async () => {
  const cache = new LiveThreadList();
  const row = (id: string, recencyAt: number) => ({ id, name: id, cwd: '/p', recencyAt });
  cache.capture(row('older-unindexed', 10), '/p');
  const f = await fixture(false, false, undefined, true, ({ method, params }) => {
    if (method !== 'thread/list') return;
    const cursor = params.cursor as string | undefined;
    return cache.page({ cwd: '/p', sortKey: String(params.sortKey), sortDirection: String(params.sortDirection),
      ...(cursor ? { cursor } : {}) }, cursor
      ? { data: [row('middle-indexed', 8), { ...row('older-unindexed', 5), name: 'now-indexed' }], nextCursor: null }
      : { data: [row('newer-indexed', 20)], nextCursor: 'native-continuation' });
  });
  const titles = () => [...screen.getByRole('navigation', { name: 'Project的会话' })
    .querySelectorAll('.thread-link > span')].map(el => el.textContent);
  await waitFor(() => expect(titles()).toEqual(['newer-indexed', 'older-unindexed']));
  fireEvent.click(screen.getByRole('button', { name: '加载更多' }));
  await waitFor(() => expect(titles()).toEqual(['newer-indexed', 'middle-indexed', 'now-indexed']));
  expect(f.calls.filter(call => call.method === 'thread/list').at(-1)?.params.cursor).toBe('native-continuation');
  cache.capture(row('latest-live', 30), '/p');
  await act(async () => f.sockets.at(-1)!.onmessage({ data: JSON.stringify({
    type: 'notification', data: { method: 'thread/started', params: { threadId: 'latest-live' } },
  }) }));
  await waitFor(() => expect(titles()).toEqual(['latest-live', 'newer-indexed', 'middle-indexed', 'now-indexed']));
});
it('sends the visible native search order on every page and restores grouped browsing when search clears', async () => {
  const row = (id: string) => ({ id, name: id, cwd: '/p' });
  const f = await fixture(false, false, undefined, true, ({ method, params }) => {
    if (method === 'thread/list') return { data: [row(params.sortKey === 'section_position' ? 'By group' : 'By activity')], nextCursor: null };
    if (method !== 'thread/search') return;
    const order = String(params.sortKey);
    const first = { thread: row(order + ' page one'), snippet: params.cursor ? 'refreshed match' : 'first match' };
    return { data: params.cursor ? [first, { thread: row(order + ' page two'), snippet: 'next match' }] : [first],
      nextCursor: params.cursor ? null : order + '-cursor' };
  });
  const select = () => screen.getByRole('combobox', { name: '会话排序' }) as HTMLSelectElement;
  const search = () => screen.getByRole('textbox', { name: '搜索会话' });
  fireEvent.change(select(), { target: { value: 'section_position' } });
  await screen.findByText('By group');
  fireEvent.click(screen.getByRole('button', { name: '搜索会话' }));
  fireEvent.change(search(), { target: { value: 'needle' } });
  await screen.findByText('recency_at page one');
  expect(select().value).toBe('recency_at');
  expect(Array.from(select().options, o => o.value)).toEqual(['recency_at', 'updated_at', 'created_at']);
  fireEvent.change(select(), { target: { value: 'created_at' } });
  await screen.findByText('created_at page one');
  expect(screen.queryByText('recency_at page one')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '加载更多' }));
  await screen.findByText('created_at page two');
  expect(screen.getAllByText('created_at page one')).toHaveLength(1);
  expect(screen.getByText('refreshed match')).toBeTruthy();
  expect(screen.queryByText('first match')).toBeNull();
  expect(f.calls.filter(call => call.method === 'thread/search').at(-1)?.params).toMatchObject({
    sortKey: 'created_at', sortDirection: 'desc', cursor: 'created_at-cursor', searchTerm: 'needle', projectId: 'p',
  });
  fireEvent.change(select(), { target: { value: 'updated_at' } });
  await screen.findByText('updated_at page one');
  expect(f.calls.filter(call => call.method === 'thread/search').at(-1)?.params).not.toHaveProperty('cursor');
  expect(screen.queryByText('created_at page two')).toBeNull();
  fireEvent.change(search(), { target: { value: '' } });
  expect(select().value).toBe('section_position');
  await screen.findByText('By group');
  expect(f.calls.filter(call => call.method === 'thread/list').at(-1)?.params).toMatchObject({ sortKey: 'section_position', sortDirection: 'asc' });
  fireEvent.change(search(), { target: { value: 'needle again' } });
  await screen.findByText('updated_at page one');
  expect(select().value).toBe('updated_at');
  fireEvent.click(screen.getByRole('button', { name: '搜索会话' }));
  expect(screen.queryByRole('textbox', { name: '搜索会话' })).toBeNull();
  expect(select().value).toBe('section_position');
  await screen.findByText('By group');
});
it('leaves archived and search filters when creating a new conversation so the new row stays discoverable', async () => {
  let created = false;
  const newThread = { id: 'new-visible', name: 'Created conversation', cwd: '/p', status: { type: 'idle' } };
  const f = await fixture(false, false, undefined, true, call => {
    if (call.method === 'thread/search') return { data: [], nextCursor: null };
    if (call.method === 'thread/list') return { data: [], liveData: !call.params.archived && created ? [newThread] : [], nextCursor: null };
    if (call.method === 'conversation/start') { created = true; return { thread: newThread }; }
    if (call.method === 'defaults/read') return { model: 'fixture-model', modelProvider: 'harness_fixture' };
    if (call.params.threadId === newThread.id && call.method === 'thread/read') return { thread: newThread };
    return undefined;
  });
  fireEvent.click(screen.getByRole('button', { name: '已归档' }));
  fireEvent.click(screen.getByRole('button', { name: '搜索会话' }));
  fireEvent.change(screen.getByRole('textbox', { name: '搜索会话' }), { target: { value: 'unrelated old query' } });
  await waitFor(() => expect(f.count('thread/search')).toBeGreaterThan(0));
  fireEvent.click(screen.getByRole('button', { name: '新会话' }));
  await waitFor(() => expect(f.calls.filter(call => call.method === 'thread/list').at(-1)?.params.archived).toBe(false));
  expect(screen.getByRole('textbox', { name: '搜索会话' })).toHaveProperty('value', '');
  fireEvent.change(screen.getByRole('textbox', { name: '给 Codex 的消息' }), { target: { value: 'Create a visible conversation' } });
  const send = screen.getByRole('button', { name: '发送消息' });
  await waitFor(() => expect(send.matches(':disabled')).toBe(false)); fireEvent.click(send);
  await waitFor(() => expect(within(screen.getByRole('navigation', { name: 'Project的会话' }))
    .getByRole('button', { name: 'Created conversation' })).toBeTruthy());
  expect(f.count('conversation/start')).toBe(1);
  fireEvent.click(screen.getByRole('button', { name: '新会话' }));
  await waitFor(() => expect(new URL(location.href).searchParams.get('thread')).toBeNull());
  await waitFor(() => expect(within(screen.getByRole('navigation', { name: 'Project的会话' }))
    .getByRole('button', { name: 'Created conversation' })).toBeTruthy());
});
it('uses explicit intent for an unknown deep link and invalidates selection proof after a reconnect', async () => {
  const f = await fixture(true);
  fireEvent.click(screen.getByLabelText('会话操作'));
  expect(screen.getByText('会话归档状态未同步，请明确选择目标状态。')).toBeTruthy();
  expect(screen.getByRole('button', { name: '恢复已归档会话' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '已归档' }));
  await screen.findByRole('button', { name: '恢复会话' });
  fireEvent.click(screen.getByRole('button', { name: '已归档' }));
  await waitFor(() =>
    expect(f.calls.filter((call) => call.method === 'thread/list').at(-1)?.params.archived).toBe(
      false,
    ),
  );
  expect(screen.getByRole('button', { name: '恢复会话' })).toBeTruthy();
  await act(async () => f.state(false));
  await act(async () => f.state(true));
  await screen.findByText('会话归档状态未同步，请明确选择目标状态。');
  fireEvent.click(screen.getByRole('button', { name: '恢复已归档会话' }));
  await waitFor(() => expect(f.count('thread/unarchive')).toBe(1));
});
it('opens process and remote settings read-only without starting execution or registering connections', async () => {
  const f = await fixture();
  fireEvent.click(screen.getByRole('button', { name: '打开命令进程' }));
  await screen.findByRole('heading', { name: '直接执行命令' });
  await waitFor(() => expect(f.count('process/list')).toBe(1));
  fireEvent.click(screen.getByRole('button', { name: '打开设置' }));
  await act(async () => { await import('../components/Settings'); });
  fireEvent.click(await screen.findByRole('button', { name: '远端环境与连接' }));
  await screen.findByRole('heading', { name: '远端执行环境' });
  await waitFor(() => expect(f.count('remoteControl/status/read')).toBe(1));
  expect(f.count('process/spawn')).toBe(0);
  expect(f.count('environment/add')).toBe(0);
  expect(f.count('environment/info')).toBe(0);
  expect(f.count('remoteControl/enable')).toBe(0);
});
it('keeps the voice panel mounted when returning to chat and does not implicitly start it', async () => {
  const f = await fixture();
  fireEvent.click(screen.getByLabelText('会话操作'));
  fireEvent.click(screen.getByRole('button', { name: '实时语音与文字' }));
  await screen.findByRole('heading', { name: '实时语音' });
  await waitFor(() => expect(f.count('thread/realtime/listVoices')).toBe(1));
  fireEvent.click(screen.getByRole('button', { name: '← 返回聊天' }));
  expect(document.querySelector('.realtime-panel')).toBeTruthy();
  expect(screen.queryByRole('heading', { name: '实时语音' })).toBeNull();
  expect(f.count('thread/realtime/start')).toBe(0);
  expect(f.count('thread/realtime/stop')).toBe(0);
});
it('retains owner-only OAuth handoff after configuration refresh without starting it on open', async () => {
  let resolveGateway!: (value: Record<string, unknown>) => void;
  const initialGateway = new Promise<Record<string, unknown>>(resolve => { resolveGateway = resolve; });
  let gatewayReads = 0;
  const f = await fixture(false, false, undefined, true, call =>
    call.method === 'account/gatewayOAuth/read' && ++gatewayReads === 1 ? initialGateway : undefined);
  fireEvent.click(screen.getByRole('button', { name: '打开设置' }));
  await act(async () => { await import('../components/Settings'); });
  fireEvent.click(await screen.findByRole('button', { name: '模型供应商' }));
  fireEvent.click(await screen.findByText('供应商网关 OAuth', { selector: 'summary' }));
  await waitFor(() => expect(f.count('account/gatewayOAuth/read')).toBe(1));
  const consent = screen.getByRole('checkbox', { name: '确认开始当前供应商的网关授权流程' });
  fireEvent.click(consent);
  expect(screen.getByRole('button', { name: '开始网关授权' }).matches(':disabled')).toBe(true);
  expect(f.count('account/gatewayOAuth/login')).toBe(0);
  await act(async () => {
    resolveGateway({ providerId: 'fixture-provider', providerName: 'Fixture', required: true, status: 'notReady', error: null });
    await initialGateway;
  });
  await screen.findByText('当前供应商：Fixture');
  expect(consent).toHaveProperty('checked', false);
  fireEvent.click(consent);
  fireEvent.click(await enabledButton({ name: '开始网关授权' }));
  // Preserve the real IndexedDB/receipt path and flush its resulting configuration refresh.
  await act(settleMutations);
  const link = await screen.findByRole('link', { name: '打开此连接的网关授权链接 ↗' });
  expect(link.getAttribute('href')).toBe('https://example.invalid/fixture-authorization');
  await waitFor(() => expect(f.count('account/gatewayOAuth/read')).toBeGreaterThan(1));
  expect(screen.getByRole('link', { name: '打开此连接的网关授权链接 ↗' })).toBe(link);
  expect(f.count('account/gatewayOAuth/login')).toBe(1);
  expect(f.calls.filter(call => call.method === 'account/gatewayOAuth/handoff').every(call => call.params.handoffId === 'fixture-handoff')).toBe(true);
});
it('retains an accepted owner pairing through ordinary configuration revision changes', async () => {
  const f = await fixture();
  fireEvent.click(screen.getByRole('button', { name: '打开设置' }));
  await act(async () => { await import('../components/Settings'); });
  fireEvent.click(await screen.findByRole('button', { name: '远端环境与连接' }));
  await screen.findByText('状态：已连接 · fixture');
  await waitFor(() => expect(f.count('remoteControl/client/list')).toBe(1));
  fireEvent.click(screen.getByText('配对新的客户端', { selector: 'summary' }));
  fireEvent.click(screen.getByRole('checkbox', { name: '确认创建用于授权新客户端的配对码' }));
  fireEvent.click(await enabledButton({ name: '创建一次配对' }));
  const code = await screen.findByRole('textbox', { name: '配对码' });
  expect((code as HTMLTextAreaElement).value).toBe('owner-only-fixture-code');
  await waitFor(() => expect(f.count('remoteControl/status/read')).toBeGreaterThan(1));
  expect((screen.getByRole('textbox', { name: '配对码' }) as HTMLTextAreaElement).value).toBe(
    'owner-only-fixture-code',
  );
  expect(f.count('remoteControl/pairing/start')).toBe(1);
});

it('keeps the workspace closed after authentication is lost while the initial session waits for recovery storage', async () => {
  let release!: () => void;
  const initialize = vi.spyOn(operationStorage, 'initializeOperations').mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const session = vi.spyOn(Api.prototype, 'session');
  vi.stubGlobal('fetch', vi.fn().mockImplementation(async (url: string) => url === '/api/session'
    ? { ok: true, status: 200, json: async () => ({ authenticated: true, operationRecoveryProtocol: 2, csrf: 'old' }) }
    : { ok: false, status: 401, json: async () => ({ ok: false, error: { code: 'unauthorized' } }) }));
  render(<App />);
  await waitFor(() => expect(initialize).toHaveBeenCalledOnce());
  const api = session.mock.contexts[0] as Api;
  await act(async () => { await expect(api.call('project/list')).rejects.toMatchObject({ code: 'unauthorized' }); release(); });
  expect(await screen.findByRole('button', { name: '进入工作台 →' })).toBeTruthy();
  expect(screen.queryByRole('textbox', { name: '消息' })).toBeNull();
  expect(api.csrf).toBe('');
  expect(screen.getByRole('alert').textContent).toContain('登录状态已变化');
});

it('manages an unselected sidebar conversation without opening or resuming that conversation', async () => {
  const other = { id: 'other-row', name: 'Other row', cwd: '/p' };
  const f = await fixture(false, false, undefined, true, call => {
    if (call.method === 'thread/list') return { data: [{ id: 't', name: 'Current thread', cwd: '/p' }, other], nextCursor: null };
    if (call.method === 'thread/name/set') return {};
    return undefined;
  });
  fireEvent.change(screen.getByRole('textbox', { name: '给 Codex 的消息' }), { target: { value: 'keep current draft' } });
  const before = f.calls.length;
  fireEvent.click(await screen.findByRole('button', { name: '管理会话：Other row' }));
  fireEvent.click(within(screen.getByRole('group', { name: '管理会话：Other row' })).getByRole('button', { name: '重命名会话' }));
  fireEvent.change(screen.getByRole('textbox', { name: '会话名称' }), { target: { value: 'Changed other row' } });
  fireEvent.click(await enabledButton({ name: '保存名称' }));
  await waitFor(() => expect(f.count('thread/name/set')).toBe(1));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '重命名会话' })).toBeNull());
  expect(f.calls.find(call => call.method === 'thread/name/set')?.params).toEqual({ threadId: 'other-row', name: 'Changed other row' });
  expect(f.calls.slice(before).some(call => call.method === 'thread/resume' || (call.method === 'thread/read' && call.params.threadId === 'other-row'))).toBe(false);
  expect(new URL(location.href).searchParams.get('thread')).toBe('t');
  expect((screen.getByRole('textbox', { name: '给 Codex 的消息' }) as HTMLTextAreaElement).value).toBe('keep current draft');
});

it.each([false, true])('creates a separate converted chat and protects the original draft (storage failure %s)', async failStorage => {
  const f = await fixture(false, false, undefined, true, call => call.method === 'thread/convert'
    ? { thread: { id: 'converted', modelProvider: 'harness_fixture' }, sourceThreadId: 't', sourceProvider: 'harness_fixture', targetProvider: 'harness_fixture' }
    : call.params.threadId === 'converted' && call.method === 'thread/session'
      ? { requiresResume: false, thread: { id: 'converted', cwd: '/p', modelProvider: 'harness_fixture' }, model: 'fixture-model', modelProvider: 'harness_fixture' }
      : call.params.threadId === 'converted' && call.method === 'thread/read'
        ? { thread: { id: 'converted', cwd: '/p', modelProvider: 'harness_fixture' } } : undefined);
  if (failStorage) vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('storage full', 'QuotaExceededError'); });
  fireEvent.change(screen.getByRole('textbox', { name: '给 Codex 的消息' }), { target: { value: 'keep conversion draft' } });
  fireEvent.click(screen.getByLabelText('会话操作'));
  fireEvent.click(screen.getByRole('button', { name: '切换供应商 / 转换会话' }));
  fireEvent.change(screen.getByRole('combobox', { name: '目标模型' }), { target: { value: JSON.stringify(['harness_fixture', 'fixture-model']) } });
  fireEvent.click(await enabledButton({ name: '继续（1/2）' }));
  expect(f.count('thread/convert')).toBe(0);
  fireEvent.click(await enabledButton({ name: '创建转换会话（2/2）' }));
  await waitFor(() => expect(f.count('thread/convert')).toBe(1));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '切换供应商 / 转换会话' })).toBeNull());
  if (failStorage) {
    expect(new URL(location.href).searchParams.get('thread')).toBe('t');
    expect(screen.getByRole('textbox', { name: '给 Codex 的消息' })).toHaveProperty('value', 'keep conversion draft');
    expect(screen.getByText(/新会话已创建，当前输入仍保留在这里/)).toBeTruthy();
  } else {
    await waitFor(() => expect(new URL(location.href).searchParams.get('thread')).toBe('converted'));
    expect(readDraft('t').text).toBe('keep conversion draft');
  }
  expect(f.calls.find(call => call.method === 'thread/convert')?.params).toEqual({ threadId: 't', sourceProvider: 'harness_fixture', targetProvider: 'harness_fixture', model: 'fixture-model', confirm: true });
  expect(f.count('turn/start')).toBe(0); expect(f.count('conversation/start')).toBe(0);
});

it.each(['sidebar', 'settings'])('refuses removing the current project from %s while its draft cannot be saved', async source => {
  const f = await fixture();
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('storage full', 'QuotaExceededError'); });
  fireEvent.change(screen.getByRole('textbox', { name: '给 Codex 的消息' }), { target: { value: 'unsaved current draft' } });
  if (source === 'sidebar') {
    fireEvent.click(screen.getByRole('button', { name: '管理项目：Project' }));
    fireEvent.click(screen.getByRole('button', { name: '移除项目（保留目录）' }));
  } else {
    fireEvent.click(screen.getByRole('button', { name: '打开设置' }));
    await act(async () => { await import('../components/Settings'); });
    fireEvent.click(await screen.findByRole('button', { name: '项目目录' }));
    fireEvent.click(screen.getByRole('button', { name: '移除项目' }));
  }
  fireEvent.click(await enabledButton({ name: '移除项目' }));
  await screen.findByText(/当前草稿尚未安全保存。请先关闭此窗口/);
  expect(f.count('project/remove')).toBe(0);
  expect(new URL(location.href).searchParams.get('thread')).toBe('t');
  expect((screen.getByRole('textbox', { name: '给 Codex 的消息' }) as HTMLTextAreaElement).value).toBe('unsaved current draft');
});


it('offers unique unlabelled models for an old thread and resumes without inventing a provider', async () => {
  const thread = { id: 't', name: 'Current thread', cwd: '/p', status: { type: 'notLoaded' } };
  const f = await fixture(false, true, undefined, true, call => {
    if (call.method === 'thread/read') return { thread };
    if (call.method === 'model/list') return { data: [{ id: 'legacy-choice', supportedReasoningEfforts: [] },
      { id: 'a1', model: 'ambiguous' }, { id: 'a2', model: 'ambiguous' }], nextCursor: null };
    return undefined;
  }, false, false);
  fireEvent.click(screen.getByLabelText('选择模型与思考强度'));
  await screen.findByRole('option', { name: 'legacy-choice' });
  expect(screen.queryByRole('option', { name: 'ambiguous' })).toBeNull();
  fireEvent.change(screen.getByRole('combobox', { name: '模型' }), { target: { value: 'legacy-choice' } });
  fireEvent.click(await enabledButton({ name: '加载并继续（可能恢复待执行任务）' }));
  await waitFor(() => expect(f.calls.find(call => call.method === 'thread/resume')?.params.options).toEqual({ model: 'legacy-choice' }));
});

it('retains a paged alias draft until its provider is confirmed, then sends normally on that provider', async () => {
  writeDraft({ ...emptyDraft('t'), text: 'alias draft', options: { model: 'fixture-model', modelProvider: 'harness_chatgpt', effort: 'medium', sandbox: 'workspace-write' } });
  const thread = { id: 't', name: 'Current thread', cwd: '/p', modelProvider: 'openai', status: { type: 'idle' } };
  const f = await fixture(false, false, undefined, true, call => {
    if (call.method === 'thread/read') return { thread };
    if (call.method === 'thread/session') return { requiresResume: false, thread, model: 'fixture-model', modelProvider: 'openai' };
    if (call.method === 'model/list') return call.params.cursor
      ? { data: [{ id: 'fixture-model', modelProvider: 'harness_chatgpt', providerAliases: ['openai'], supportedReasoningEfforts: [{ reasoningEffort: 'medium' }] }], nextCursor: null }
      : { data: [{ id: 'other', modelProvider: 'other' }], nextCursor: 'aliases-next' };
    if (call.method === 'turn/start') return { turn: { id: 'sent', status: 'inProgress', items: [] } };
    return undefined;
  }, false, false);
  await screen.findByText('正在核对草稿模型的供应商归属，请完成模型目录读取后再发送。');
  expect(readDraft('t')).toMatchObject({ text: 'alias draft', options: { modelProvider: 'harness_chatgpt', effort: 'medium', sandbox: 'workspace-write' } });
  expect(screen.getByRole('button', { name: '发送消息' }).matches(':disabled')).toBe(true);
  fireEvent.click(screen.getByLabelText('选择模型与思考强度'));
  fireEvent.click(await enabledButton({ name: '加载更多模型' }));
  await screen.findByRole('option', { name: 'fixture-model' });
  expect(readDraft('t')).toMatchObject({ text: 'alias draft', options: { modelProvider: 'harness_chatgpt', effort: 'medium' } });
  fireEvent.click(await enabledButton({ name: '发送消息' }));
  await waitFor(() => expect(f.count('turn/start')).toBe(1));
  expect(f.calls.find(call => call.method === 'turn/start')?.params.options).toMatchObject({ modelProvider: 'harness_chatgpt', model: 'fixture-model' });
  expect(f.count('thread/convert')).toBe(0);
});

it('clears only a confirmed foreign model override and preserves message, attachments and other options', async () => {
  const attachments = [{ attachmentId: 'kept', name: 'note.txt', size: 4, mimeType: 'text/plain' }];
  writeDraft({ ...emptyDraft('t'), text: 'kept body', attachments, options: { model: 'foreign', modelProvider: 'foreign', effort: 'max', sandbox: 'workspace-write', personality: 'friendly' } });
  await fixture();
  await screen.findByText(/已移除草稿中其他供应商的模型和强度选择/);
  expect(readDraft('t')).toMatchObject({ text: 'kept body', attachments, options: { sandbox: 'workspace-write', personality: 'friendly' } });
  expect(readDraft('t').options).not.toHaveProperty('model');
  expect(readDraft('t').options).not.toHaveProperty('modelProvider');
  expect(readDraft('t').options).not.toHaveProperty('effort');
});

it('does not auto-resume the source while conversion is pending or unknown, and restores normal loading after terminal proof', async () => {
  let fail!: (reason: Error) => void, cold = false;
  const f = await fixture(false, false, undefined, true, call => {
    if (call.method === 'thread/convert') return new Promise((_resolve, reject) => { fail = reject; });
    if (call.method === 'thread/session' && cold) return { requiresResume: true, requiresContinuationConfirmation: false };
    if (call.method === 'thread/resume') cold = false;
    return undefined;
  });
  fireEvent.change(screen.getByRole('textbox', { name: '给 Codex 的消息' }), { target: { value: 'preserved draft' } });
  fireEvent.click(screen.getByLabelText('会话操作'));
  fireEvent.click(screen.getByRole('button', { name: '切换供应商 / 转换会话' }));
  fireEvent.change(screen.getByRole('combobox', { name: '目标模型' }), { target: { value: JSON.stringify(['harness_fixture', 'fixture-model']) } });
  fireEvent.click(await enabledButton({ name: '继续（1/2）' }));
  fireEvent.click(await enabledButton({ name: '创建转换会话（2/2）' }));
  await waitFor(() => expect(fail).toBeTypeOf('function'));
  const before = f.count('thread/session'); cold = true;
  await act(async () => f.sockets[0]!.onmessage({ data: JSON.stringify({ type: 'notification', data: { method: 'thread/closed', params: { threadId: 't' } } }) }));
  await waitFor(() => expect(f.count('thread/session')).toBeGreaterThan(before));
  expect(f.count('thread/resume')).toBe(0);
  await act(async () => fail(new Error('conversion response lost')));
  await screen.findByRole('button', { name: '查询原转换操作回执' });
  expect(f.count('thread/resume')).toBe(0); expect(f.count('thread/convert')).toBe(1);
  const operation = (await listOperations()).find(row => row.method === 'thread/convert')!;
  expect(operation.state).toBe('unknown');
  fireEvent.click(screen.getByRole('button', { name: '关闭（保留操作记录）' }));
  await act(async () => updateOperation(operation.id, 'not_sent'));
  await waitFor(() => expect(f.count('thread/resume')).toBe(1));
  expect(f.count('thread/convert')).toBe(1); expect(f.count('turn/start')).toBe(0);
  expect(readDraft('t').text).toBe('preserved draft');
});

it('rereads project ownership, model configuration and pending prompts when the event stream requests resynchronization', async () => {
  const f=await fixture();
  const methods=['project/list','model/list','prompt/list','thread/read','thread/history'];
  const before=methods.map(method=>f.count(method));
  act(()=>f.sockets.at(-1)!.onmessage({data:JSON.stringify({type:'resync',data:{reason:'event_capacity'}})}));
  await waitFor(()=>methods.forEach((method,i)=>expect(f.count(method),method).toBeGreaterThan(before[i]!)));
  expect(f.count('turn/start')).toBe(0);
});
