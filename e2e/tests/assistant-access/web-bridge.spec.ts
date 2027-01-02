import { ChildProcess, spawn } from 'child_process';
import path from 'path';
import { createInterface } from 'readline';
import type { Page } from '@playwright/test';
import { expect, test } from '../../fixtures/test.fixture';

const BRIDGE = path.resolve(__dirname, '../../../tools/mcp-web-bridge/bridge.cjs');
const BRIDGE_ORIGIN = 'http://127.0.0.1:3877';

interface ToolReply {
  result: {
    isError?: boolean;
    content: { text: string }[];
    structuredContent: Record<string, any>;
  };
}

/** The assistant's side: the real bridge, driven over stdio. */
class Assistant {
  private readonly _child: ChildProcess;
  private readonly _pending = new Map<number, (reply: any) => void>();
  private _nextId = 1;

  constructor(key: string, origin: string) {
    this._child = spawn(process.execPath, [BRIDGE], {
      env: { ...process.env, SP_ACCESS_KEY: key, SP_APP_ORIGIN: origin },
    });
    createInterface({ input: this._child.stdout! }).on('line', (line) => {
      const message = JSON.parse(line);
      this._pending.get(message.id)?.(message);
    });
  }

  request(method: string, params: unknown = {}): Promise<any> {
    const id = this._nextId++;
    return new Promise((resolve) => {
      this._pending.set(id, resolve);
      this._child.stdin!.write(
        JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n',
      );
    });
  }

  callTool(name: string, args: Record<string, unknown> = {}): Promise<ToolReply> {
    return this.request('tools/call', { name, arguments: args });
  }

  stop(): void {
    this._child.kill();
  }
}

const openPanel = async (page: Page): Promise<void> => {
  await page.goto('/#/config');
  const section = page
    .locator('config-section')
    .filter({ has: page.getByText('Misc Settings', { exact: true }) });
  await section.locator('.collapsible-header').first().click();
  await expect(page.locator('formly-assistant-web-access-settings')).toBeVisible();
};

const enableAccess = async (page: Page, permissions: string[]): Promise<string> => {
  const panel = page.locator('formly-assistant-web-access-settings');
  await panel.getByText('Enable assistant access (MCP)').click();
  for (const permission of permissions) {
    await panel.getByText(permission).click();
  }
  const command = await panel.locator('textarea').inputValue();
  return /SP_ACCESS_KEY=(\S+)/.exec(command)![1];
};

// One fixed port, so one bridge at a time.
test.describe.configure({ mode: 'serial' });

test.describe('Assistant access in the web app', () => {
  let assistant: Assistant | undefined;

  test.afterEach(() => {
    assistant?.stop();
    assistant = undefined;
  });

  test('a task created through the bridge survives a reload', async ({
    page,
    workViewPage,
    taskPage,
  }) => {
    await workViewPage.waitForTaskList();
    await openPanel(page);
    const key = await enableAccess(page, ['Read tasks', 'Add new tasks to the Inbox']);
    assistant = new Assistant(key, new URL(page.url()).origin);
    await assistant.request('initialize', { protocolVersion: '2025-06-18' });

    const panel = page.locator('formly-assistant-web-access-settings');
    const status = panel.locator('.status');
    // Playwright denies permissions a test has not asked for.
    await expect(status).toContainText('the browser blocks access');
    await page.context().grantPermissions(['local-network-access']);
    await expect(status).toHaveText('Connected', { timeout: 15000 });
    await panel.scrollIntoViewIfNeeded();
    await panel.screenshot({ path: '.tmp/e2e-test-results/assistant-web-access.png' });

    const { result } = await assistant.request('tools/list');
    const names = result.tools.map((tool: { name: string }) => tool.name);
    expect(names).toContain('create_task');
    expect(names).not.toContain('set_current_task');

    const created = await assistant.callTool('create_task', {
      title: 'From the assistant',
    });
    expect(created.result.structuredContent.status).toBe('created');

    await page.goto('/#/project/INBOX_PROJECT/tasks');
    await page.reload();
    await expect(taskPage.getTaskByText('From the assistant')).toBeVisible();

    // The page reconnects by itself after the reload.
    await expect
      .poll(
        async () =>
          (await assistant!.callTool('list_tasks')).result.structuredContent?.tasks?.[0]
            ?.title,
        { timeout: 20000 },
      )
      .toBe('From the assistant');
  });

  test('requests localhost only while switched on', async ({ page, workViewPage }) => {
    const calls: string[] = [];
    page.on('request', (req) => {
      if (req.url().startsWith(BRIDGE_ORIGIN)) calls.push(req.url());
    });
    await page.context().grantPermissions(['local-network-access']);
    await page.reload();
    await workViewPage.waitForTaskList();
    await openPanel(page);
    // Longer than one reconnect interval.
    await page.waitForTimeout(6000);
    expect(calls).toEqual([]);

    await enableAccess(page, []);
    await expect.poll(() => calls.length).toBeGreaterThan(0);

    await page
      .locator('formly-assistant-web-access-settings')
      .getByText('Enable assistant access (MCP)')
      .click();
    const callsWhenOff = calls.length;
    await page.waitForTimeout(6000);
    expect(calls.length).toBe(callsWhenOff);
  });
});
