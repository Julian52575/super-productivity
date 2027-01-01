import type { Browser, BrowserContext, Page } from '@playwright/test';
import { expect, test } from '../../fixtures/test.fixture';
import { SyncPage } from '../../pages/sync.page';
import { WorkViewPage } from '../../pages/work-view.page';
import { FakeGoogleDrive } from '../../utils/fake-google-drive';
import { pendingOpCount } from '../../utils/file-sync-churn';
import {
  closeContextsSafely,
  passSyncSignInDialog,
  setupSyncClient,
} from '../../utils/sync-helpers';
import { waitForStatePersistence } from '../../utils/waits';

interface Client {
  page: Page;
  sync: SyncPage;
  work: WorkViewPage;
}

const expectSynced = async ({ page, sync }: Client): Promise<void> => {
  await expect.poll(() => pendingOpCount(page), { timeout: 30000 }).toBe(0);
  await expect(sync.syncSpinner).toBeHidden({ timeout: 30000 });
  await expect(sync.syncConfirmedIcon).toBeVisible({ timeout: 30000 });
};

const syncNow = async (c: Client): Promise<void> => {
  const response = c.page.waitForResponse(/googleapis\.com/);
  await c.sync.syncBtn.click();
  await response;
  await expectSynced(c);
};

const addTask = async (c: Client, title: string): Promise<void> => {
  await c.work.addTask(title);
  await waitForStatePersistence(c.page);
};

const expectTasks = async (c: Client, titles: string[]): Promise<void> => {
  for (const title of titles) {
    await expect(c.page.locator('task', { hasText: title })).toBeVisible();
  }
  await expect(c.page.locator('task')).toHaveCount(titles.length);
};

test.describe('Google Drive sync', () => {
  let contexts: BrowserContext[];
  let drive: FakeGoogleDrive;

  const createClient = async (
    browser: Browser,
    baseURL: string | undefined,
  ): Promise<Client> => {
    const { context, page } = await setupSyncClient(browser, baseURL);
    contexts.push(context);
    await drive.attach(context);
    const work = new WorkViewPage(page);
    await work.waitForTaskList();
    return { page, sync: new SyncPage(page), work };
  };

  const setup = async (c: Client): Promise<void> => {
    await c.sync.syncBtn.click();
    await passSyncSignInDialog(c.page);
    await c.sync.providerSelect.click();
    await c.page.locator('mat-option', { hasText: 'Google Drive' }).click();
    await c.sync.saveBtn.click();
    await c.page.locator('.e2e-setup-encrypt-skip').click();
    await expect(c.page.locator('dialog-sync-cfg')).toBeHidden();
    await expectSynced(c);
  };

  test.beforeEach(() => {
    contexts = [];
    drive = new FakeGoogleDrive();
  });

  test.afterEach(async () => {
    await closeContextsSafely(...contexts);
  });

  test('syncs two devices through one self-created folder', async ({
    browser,
    baseURL,
  }) => {
    const a = await createClient(browser, baseURL);
    await addTask(a, 'First on A');
    await setup(a);
    const b = await createClient(browser, baseURL);
    await setup(b);
    await expectTasks(b, ['First on A']);

    // Both sides change before either syncs.
    await addTask(a, 'Later on A');
    await addTask(b, 'Made on B');
    await syncNow(a);
    await syncNow(b);
    await syncNow(a);
    const all = ['First on A', 'Later on A', 'Made on B'];
    await expectTasks(a, all);
    await expectTasks(b, all);

    const folders = drive.items.filter((i) => i.isFolder);
    expect(folders).toHaveLength(1);
    // Development builds add `-dev`.
    expect(folders[0].name).toMatch(/^super-productivity-julian52575(-dev)?$/);
    expect(folders[0].parent).toBe('root');
    const files = drive.items.filter((i) => !i.isFolder);
    expect(files.length).toBeGreaterThan(0);
    expect(files.every((i) => i.parent === folders[0].id)).toBe(true);
    expect(new Set(files.map((i) => i.name)).size).toBe(files.length);
  });

  test('renews an expired sign-in with one click and keeps pending changes', async ({
    browser,
    baseURL,
  }) => {
    const a = await createClient(browser, baseURL);
    await addTask(a, 'Before expiry');
    await setup(a);
    expect(drive.signInCount).toBe(1);

    drive.expireAccessTokens();
    await addTask(a, 'While expired');
    expect(await pendingOpCount(a.page)).toBeGreaterThan(0);
    await a.sync.syncBtn.click();
    await expectSynced(a);
    expect(drive.signInCount).toBe(2);

    const b = await createClient(browser, baseURL);
    await setup(b);
    await expectTasks(b, ['Before expiry', 'While expired']);
  });

  test('offers the sign-in when a background sync finds it expired', async ({
    browser,
    baseURL,
  }) => {
    const a = await createClient(browser, baseURL);
    await addTask(a, 'Before reload');
    await setup(a);

    drive.expireAccessTokens();
    await a.page.reload();
    const signInBtn = a.page.locator('snack-custom').getByRole('button', {
      name: 'Sign in',
    });
    await expect(signInBtn).toBeVisible({ timeout: 30000 });
    expect(drive.signInCount).toBe(1);
    await signInBtn.click();
    await expectSynced(a);
    expect(drive.signInCount).toBe(2);
    await expectTasks(a, ['Before reload']);
  });
});
