import { TestBed } from '@angular/core/testing';
import { LocalRestApiRouterService } from '../electron/local-rest-api-router.service';
import { LS } from '../persistence/storage-keys.const';
import {
  ASSISTANT_WEB_BRIDGE_RECONNECT_MS,
  ASSISTANT_WEB_BRIDGE_URL,
  AssistantWebBridgeService,
} from './assistant-web-bridge.service';

const TASK = { id: 't1', title: 'Write report', notes: 'private', tagIds: [] };

describe('AssistantWebBridgeService', () => {
  let fetchSpy: jasmine.Spy;
  let permissionSpy: jasmine.Spy;
  let router: jasmine.SpyObj<LocalRestApiRouterService>;
  let stored: string | null;
  let stream: ReadableStreamDefaultController<Uint8Array>;
  let replies: { requestId: number; reply: any }[];
  let onReply: () => void;
  let services: AssistantWebBridgeService[];

  const create = (): AssistantWebBridgeService => {
    const service = TestBed.inject(AssistantWebBridgeService);
    services.push(service);
    return service;
  };

  const store = (access: unknown): void =>
    localStorage.setItem(LS.ASSISTANT_WEB_ACCESS, JSON.stringify(access));

  const until = async (isDone: () => boolean): Promise<void> => {
    for (let i = 0; i < 200 && !isDone(); i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(isDone()).withContext('condition reached').toBe(true);
  };

  const ask = async (message: unknown): Promise<any> => {
    const replied = new Promise<void>((resolve) => (onReply = resolve));
    stream.enqueue(
      new TextEncoder().encode(JSON.stringify({ requestId: 7, message }) + '\n'),
    );
    await replied;
    return replies[replies.length - 1];
  };

  const callTool = (name: string, args = {}): Promise<any> =>
    ask({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    });

  beforeEach(() => {
    stored = localStorage.getItem(LS.ASSISTANT_WEB_ACCESS);
    localStorage.removeItem(LS.ASSISTANT_WEB_ACCESS);
    services = [];
    replies = [];
    onReply = () => undefined;
    router = jasmine.createSpyObj('LocalRestApiRouterService', ['handle']);
    router.handle.and.callFake(async ({ requestId, path }) => ({
      requestId,
      status: 200,
      body: { ok: true, data: path === '/tasks' ? [TASK] : TASK },
    }));
    permissionSpy = spyOn(navigator.permissions, 'query').and.resolveTo({
      state: 'granted',
    } as PermissionStatus);
    fetchSpy = spyOn(window, 'fetch').and.callFake(async (url, init) => {
      if (String(url).includes('/connect')) {
        return new Response(
          new ReadableStream<Uint8Array>({
            start: (controller) => {
              stream = controller;
              init?.signal?.addEventListener('abort', () =>
                controller.error(new DOMException('', 'AbortError')),
              );
            },
          }),
        );
      }
      if (String(url).includes('/reply')) {
        replies.push(JSON.parse(init?.body as string));
        onReply();
      }
      return new Response(null, { status: 204 });
    });
    TestBed.configureTestingModule({
      providers: [{ provide: LocalRestApiRouterService, useValue: router }],
    });
  });

  afterEach(() => {
    services.forEach((service) => service.setEnabled(false));
    if (stored === null) {
      localStorage.removeItem(LS.ASSISTANT_WEB_ACCESS);
    } else {
      localStorage.setItem(LS.ASSISTANT_WEB_ACCESS, stored);
    }
  });

  it('requests nothing while switched off', async () => {
    store({ isEnabled: false, scopes: ['tasks:read'], key: 'k' });
    create().init();
    await Promise.resolve();

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(permissionSpy).not.toHaveBeenCalled();
  });

  it('treats unreadable stored settings as off', () => {
    localStorage.setItem(LS.ASSISTANT_WEB_ACCESS, '{broken');
    expect(create().access()).toEqual({ isEnabled: false, scopes: [], key: '' });
  });

  it('creates a key when switched on and connects with it', async () => {
    const service = create();
    service.setEnabled(true);
    await until(() => service.status() === 'CONNECTED');

    const { key } = service.access();
    expect(key).toMatch(/^sp_web_[0-9a-f]{64}$/);
    const [url, init] = fetchSpy.calls.first().args;
    expect(url).toContain(`${ASSISTANT_WEB_BRIDGE_URL}/connect`);
    expect(init.headers.Authorization).toBe(`Bearer ${key}`);
    expect(JSON.parse(localStorage.getItem(LS.ASSISTANT_WEB_ACCESS)!).key).toBe(key);
  });

  it('answers only with the tools that are granted', async () => {
    store({ isEnabled: true, scopes: ['tasks:read'], key: 'k' });
    const service = create();
    service.init();
    await until(() => service.status() === 'CONNECTED');

    const list = await ask({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(list.requestId).toBe(7);
    const names = list.reply.result.tools.map((tool: { name: string }) => tool.name);
    expect(names).toContain('list_tasks');
    expect(names).not.toContain('create_task');

    const tasks = await callTool('list_tasks');
    expect(tasks.reply.result.structuredContent.tasks[0].title).toBe('Write report');

    router.handle.calls.reset();
    expect((await callTool('create_task', { title: 'x' })).reply.error).toBeDefined();
    const notes = await callTool('get_task', { id: 't1', includeNotes: true });
    expect(notes.reply.result.isError).toBe(true);
    expect(router.handle).not.toHaveBeenCalled();
  });

  it('applies a permission change at once and tells the bridge', async () => {
    store({ isEnabled: true, scopes: ['tasks:read', 'tasks:read_notes'], key: 'k' });
    const service = create();
    service.init();
    await until(() => service.status() === 'CONNECTED');

    service.setScope('tasks:read', false);

    expect(service.access().scopes).toEqual([]);
    expect(fetchSpy.calls.mostRecent().args[0]).toContain('/tools-changed');
    expect((await callTool('list_tasks')).reply.error).toBeDefined();
  });

  it('drops the connection when switched off', async () => {
    const service = create();
    service.setEnabled(true);
    await until(() => service.status() === 'CONNECTED');
    const { signal } = fetchSpy.calls.first().args[1];

    service.setEnabled(false);

    expect(signal.aborted).toBe(true);
    expect(service.status()).toBe('OFF');
  });

  it('reports a denied permission without calling localhost', async () => {
    permissionSpy.and.resolveTo({ state: 'denied' } as PermissionStatus);
    const service = create();
    service.setEnabled(true);
    await until(() => service.status() === 'DENIED');

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('asks for the older permission name when the new one is unknown', async () => {
    permissionSpy.and.callFake(async ({ name }: { name: string }) => {
      if (name === 'loopback-network') throw new TypeError();
      return { state: 'denied' } as PermissionStatus;
    });
    const service = create();
    service.setEnabled(true);
    await until(() => service.status() === 'DENIED');
  });

  for (const [code, status] of [
    [401, 'UNAUTHORIZED'],
    [409, 'BUSY'],
  ] as const) {
    it(`shows ${status} when the bridge answers ${code}`, async () => {
      fetchSpy.and.resolveTo(new Response(null, { status: code }));
      const service = create();
      service.setEnabled(true);
      await until(() => service.status() === status);
    });
  }

  it('reconnects after the bridge went away', async () => {
    jasmine.clock().install();
    try {
      fetchSpy.and.rejectWith(new TypeError('Failed to fetch'));
      const service = create();
      service.setEnabled(true);
      const flush = async (): Promise<void> => {
        for (let i = 0; i < 20; i++) await Promise.resolve();
      };
      await flush();
      expect(service.status()).toBe('WAITING');
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      jasmine.clock().tick(ASSISTANT_WEB_BRIDGE_RECONNECT_MS);
      await flush();
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    } finally {
      jasmine.clock().uninstall();
    }
  });
});
