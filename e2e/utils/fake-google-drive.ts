import type { BrowserContext, Route } from '@playwright/test';

/* eslint-disable @typescript-eslint/naming-convention */

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'authorization, content-type',
  'access-control-allow-methods': '*',
};
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const SCOPE = 'https://www.googleapis.com/auth/drive.file';

interface DriveItem {
  id: string;
  name: string;
  parent: string;
  isFolder: boolean;
  body: string;
  headRevisionId?: string;
  createdTime: string;
}

/** In-memory Google sign-in and Drive REST API, answering by interception. */
export class FakeGoogleDrive {
  readonly items: DriveItem[] = [];
  signInCount = 0;
  private _validToken = '';
  private _counter = 0;

  async attach(context: BrowserContext): Promise<void> {
    await context.exposeFunction('__fakeGoogleSignIn', () => {
      this.signInCount++;
      this._validToken ||= `token${++this._counter}`;
      return this._validToken;
    });
    await context.route('https://accounts.google.com/gsi/client', (route) =>
      route.fulfill({
        contentType: 'text/javascript',
        body: `window.google = { accounts: { oauth2: { initTokenClient: (cfg) => ({
          requestAccessToken: () => window.__fakeGoogleSignIn().then((access_token) =>
            cfg.callback({ access_token, expires_in: 3599, scope: '${SCOPE}' })),
        }) } } };`,
      }),
    );
    await context.route('https://www.googleapis.com/**', (route) => this._handle(route));
  }

  /** Every device gets a 401 until it signs in again. */
  expireAccessTokens(): void {
    this._validToken = '';
  }

  private _add(name: string, parent: string, body: string | null): DriveItem {
    const n = ++this._counter;
    const item = {
      id: `id${n}`,
      name,
      parent,
      isFolder: body === null,
      body: body ?? '',
      headRevisionId: body === null ? undefined : `rev${n}`,
      createdTime: new Date().toISOString(),
    };
    this.items.push(item);
    return item;
  }

  private async _handle(route: Route): Promise<void> {
    const request = route.request();
    const method = request.method();
    const url = new URL(request.url());
    const json = (body: unknown, status = 200): Promise<void> =>
      route.fulfill({
        status,
        headers: CORS,
        contentType: 'application/json',
        body: JSON.stringify(body),
      });
    const meta = (i: DriveItem): object => ({
      id: i.id,
      headRevisionId: i.headRevisionId,
      createdTime: i.createdTime,
      size: i.isFolder ? undefined : String(Buffer.byteLength(i.body)),
    });
    if (method === 'OPTIONS') {
      await route.fulfill({ status: 200, headers: CORS });
      return;
    }
    const { authorization } = await request.allHeaders();
    if (!this._validToken || authorization !== `Bearer ${this._validToken}`) {
      await json({ error: { errors: [{ reason: 'authError' }] } }, 401);
      return;
    }
    if (url.pathname === '/drive/v3/about') {
      await json({ user: { permissionId: 'account-1' } });
      return;
    }
    const data = request.postDataBuffer()?.toString('utf8') ?? '';
    if (url.pathname === '/drive/v3/files' && method === 'GET') {
      const q = url.searchParams.get('q') ?? '';
      const name = /name='([^']*)'/.exec(q)?.[1];
      const parent = /'([^']*)' in parents/.exec(q)?.[1];
      const isFolder = q.includes(`mimeType='${FOLDER_MIME}'`);
      const files = this.items.filter(
        (i) =>
          i.name === name && i.isFolder === isFolder && (!parent || i.parent === parent),
      );
      await json({ files: files.map(meta) });
      return;
    }
    if (url.pathname === '/drive/v3/files') {
      const { name, parents } = JSON.parse(data);
      await json(meta(this._add(name, parents[0], null)));
      return;
    }
    if (url.pathname === '/upload/drive/v3/files') {
      const [, head, ...rest] = data.split('\r\n\r\n');
      const { name, parents } = JSON.parse(head.split('\r\n')[0]);
      const body = rest.join('\r\n\r\n').replace(/\r\n--[^\r\n]*--$/, '');
      await json(meta(this._add(name, parents[0], body)));
      return;
    }
    const item = this.items.find((i) => url.pathname.endsWith(`/${i.id}`));
    if (!item) {
      await json({}, 404);
    } else if (method === 'DELETE') {
      this.items.splice(this.items.indexOf(item), 1);
      await route.fulfill({ status: 204, headers: CORS });
    } else if (method === 'PATCH') {
      item.body = data;
      item.headRevisionId = `rev${++this._counter}`;
      await json(meta(item));
    } else if (!url.searchParams.has('alt')) {
      await json(meta(item));
    } else {
      await route.fulfill({ status: 200, headers: CORS, body: item.body });
    }
  }
}
