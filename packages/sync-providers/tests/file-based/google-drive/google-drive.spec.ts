import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GoogleDrive,
  type GoogleDriveDeps,
  type GoogleDrivePrivateCfg,
  PROVIDER_ID_GOOGLE_DRIVE,
} from '../../../src/google-drive';
import {
  HttpNotOkAPIError,
  RemoteFileNotFoundAPIError,
  SignInRequiredSPError,
  TooManyRequestsAPIError,
  UploadRevToMatchMismatchAPIError,
} from '../../../src/errors';
import { createMockSyncLogger } from '../../helpers/sync-logger';
import { createStatefulCredentialStore } from '../../helpers/credential-store';

const FOLDER = 'my-folder';
const FILE = 'sync-data.json';
const FOLDER_MIME = 'application/vnd.google-apps.folder';

interface Item {
  id: string;
  name: string;
  parent: string;
  isFolder: boolean;
  body: string;
  headRevisionId?: string;
  createdTime: string;
}

/** In-memory Drive REST API with Drive's non-unique names. */
class FakeDrive {
  items: Item[] = [];
  requests: string[] = [];
  /** Runs once, right before the next matching request is answered. */
  before: { match: (method: string, url: string) => boolean; run: () => void } | null =
    null;
  respondWith: Response | null = null;
  hasEmptyFirstPage = false;
  deletedParents = new Set<string>();
  staleListMeta: object = {};
  private _counter = 0;

  add(name: string, parent: string, body: string | null, createdTime?: string): Item {
    const n = ++this._counter;
    const item: Item = {
      id: `id${n}`,
      name,
      parent,
      isFolder: body === null,
      body: body ?? '',
      headRevisionId: body === null ? undefined : `rev${n}`,
      createdTime: createdTime ?? `2027-01-01T00:00:${String(n).padStart(2, '0')}Z`,
    };
    this.items.push(item);
    return item;
  }

  write(item: Item, body: string): void {
    item.body = body;
    item.headRevisionId = `rev${++this._counter}`;
  }

  fetch = async (input: unknown, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    const method = init.method ?? 'GET';
    this.requests.push(`${method} ${url.pathname}`);
    if (this.before?.match(method, String(input))) {
      const { run } = this.before;
      this.before = null;
      run();
    }
    if (this.respondWith) {
      return this.respondWith;
    }
    const json = (v: unknown): Response => new Response(JSON.stringify(v));
    const meta = (i: Item): object => ({
      id: i.id,
      headRevisionId: i.headRevisionId,
      createdTime: i.createdTime,
      size: i.isFolder ? undefined : String(new TextEncoder().encode(i.body).length),
    });
    if (url.pathname === '/drive/v3/about') {
      return json({ user: { permissionId: 'account-1' } });
    }
    if (url.pathname === '/drive/v3/files' && method === 'GET') {
      const q = url.searchParams.get('q') ?? '';
      const name = /name='([^']*)'/.exec(q)?.[1];
      const parent = /'([^']*)' in parents/.exec(q)?.[1];
      const isFolder = q.includes(`mimeType='${FOLDER_MIME}'`);
      // Newest first, as Drive gives no order of its own to rely on.
      const files = this.items
        .filter(
          (i) =>
            i.name === name &&
            i.isFolder === isFolder &&
            (!parent || i.parent === parent),
        )
        .reverse();
      if (parent && this.deletedParents.has(parent)) {
        return new Response('{}', { status: 404 });
      }
      if (this.hasEmptyFirstPage && !url.searchParams.has('pageToken')) {
        return json({ files: [], nextPageToken: 'page2' });
      }
      return json({
        files: files.map((i) => ({ ...meta(i), ...this.staleListMeta })),
      });
    }
    if (url.pathname === '/drive/v3/files') {
      const { name, parents } = JSON.parse(String(init.body));
      return json(meta(this.add(name, parents[0], null)));
    }
    if (url.pathname === '/upload/drive/v3/files') {
      const [, head, rest] = String(init.body).split('\r\n\r\n');
      const { name, parents } = JSON.parse(head.split('\r\n')[0]);
      return json(
        meta(this.add(name, parents[0], rest.replace(/\r\n--[^\r\n]*--$/, ''))),
      );
    }
    const item = this.items.find((i) => url.pathname.endsWith(`/${i.id}`));
    if (!item) {
      return new Response('{}', { status: 404 });
    }
    if (method === 'DELETE') {
      this.items = this.items.filter((i) => i !== item);
      return new Response(null, { status: 204 });
    }
    if (method === 'PATCH') {
      this.write(item, String(init.body));
      return json(meta(item));
    }
    return url.searchParams.has('alt') ? new Response(item.body) : json(meta(item));
  };
}

describe('GoogleDrive', () => {
  let drive: FakeDrive;
  let store: GoogleDriveDeps['credentialStore'];

  const create = (
    cfg: GoogleDrivePrivateCfg | null = {
      accessToken: 'token',
      expiresAt: Date.now() + 3600_000,
      accountId: 'account-1',
    },
    requestAccessToken: GoogleDriveDeps['requestAccessToken'] = vi.fn(),
  ): GoogleDrive => {
    store = createStatefulCredentialStore<
      typeof PROVIDER_ID_GOOGLE_DRIVE,
      GoogleDrivePrivateCfg
    >(cfg);
    return new GoogleDrive(
      { folderName: FOLDER },
      {
        logger: createMockSyncLogger(),
        webFetch: () => drive.fetch as typeof fetch,
        credentialStore: store,
        requestAccessToken,
      },
    );
  };

  const names = (isFolder: boolean): string[] =>
    drive.items.filter((i) => i.isFolder === isFolder).map((i) => i.name);

  beforeEach(() => {
    drive = new FakeDrive();
  });

  it('creates the folder and the file on the first upload, then reads it back', async () => {
    const provider = create();
    const { rev } = await provider.uploadFile(FILE, 'héllo', null);

    expect(names(true)).toEqual([FOLDER]);
    expect(await provider.downloadFile(FILE)).toEqual({ rev, dataStr: 'héllo' });
    expect(await provider.getFileRev(FILE)).toEqual({ rev });
  });

  it('reuses the folder that another device created', async () => {
    await create().uploadFile(FILE, 'a', null);
    await create().uploadFile('other.json', 'b', null);
    expect(names(true)).toEqual([FOLDER]);
  });

  it('does not create the folder by reading', async () => {
    await expect(create().downloadFile(FILE)).rejects.toThrow(RemoteFileNotFoundAPIError);
    expect(drive.items).toEqual([]);
  });

  it('replaces the file when the revision matches', async () => {
    const provider = create();
    const first = await provider.uploadFile(FILE, 'a', null);
    const second = await provider.uploadFile(FILE, 'b', first.rev);
    expect(second.rev).not.toBe(first.rev);
    expect((await provider.downloadFile(FILE)).dataStr).toBe('b');
    expect(names(false)).toEqual([FILE]);
  });

  it('refuses outdated revisions and an unexpected existing file, unless forced', async () => {
    const provider = create();
    const { rev } = await provider.uploadFile(FILE, 'a', null);
    drive.write(drive.items[1], 'remote change');

    for (const outdated of [rev, null]) {
      await expect(provider.uploadFile(FILE, 'b', outdated)).rejects.toThrow(
        UploadRevToMatchMismatchAPIError,
      );
    }
    expect(drive.items[1].body).toBe('remote change');

    await provider.uploadFile(FILE, 'forced', null, true);
    expect(drive.items[1].body).toBe('forced');
  });

  it('returns a revision that cannot overwrite a change made during the download', async () => {
    const provider = create();
    await provider.uploadFile(FILE, 'a', null);
    drive.before = {
      match: (_, url) => url.includes('alt=media'),
      run: () => drive.write(drive.items[1], 'newer'),
    };
    const { rev } = await provider.downloadFile(FILE);
    await expect(provider.uploadFile(FILE, 'b', rev)).rejects.toThrow(
      UploadRevToMatchMismatchAPIError,
    );
  });

  it('keeps only the older file when two devices create it at once', async () => {
    const provider = create();
    const folder = drive.add(FOLDER, 'root', null);
    drive.before = {
      match: (method, url) => method === 'POST' && url.includes('/upload/'),
      run: () => drive.add(FILE, folder.id, 'theirs', '2026-01-01T00:00:00Z'),
    };
    await expect(provider.uploadFile(FILE, 'ours', null)).rejects.toThrow(
      UploadRevToMatchMismatchAPIError,
    );
    expect(drive.items.filter((i) => !i.isFolder).map((i) => i.body)).toEqual(['theirs']);
  });

  it('uses the older folder when two devices create it at once', async () => {
    const provider = create();
    let theirs: Item | undefined;
    drive.before = {
      match: (method) => method === 'POST',
      run: () => (theirs = drive.add(FOLDER, 'root', null, '2026-01-01T00:00:00Z')),
    };
    await provider.uploadFile(FILE, 'a', null);
    expect(names(true)).toEqual([FOLDER]);
    expect(drive.items.find((i) => !i.isFolder)?.parent).toBe(theirs?.id);
  });

  it('finds the new folder after the known one was replaced', async () => {
    const provider = create();
    await provider.uploadFile(FILE, 'a', null);
    drive.items = [];
    const folder = drive.add(FOLDER, 'root', null);
    drive.add(FILE, folder.id, 'replaced');
    expect((await provider.downloadFile(FILE)).dataStr).toBe('replaced');
  });

  it('finds the new folder when Drive answers 404 for the deleted one', async () => {
    const provider = create();
    await provider.uploadFile(FILE, 'a', null);
    drive.deletedParents.add(drive.items[0].id);
    drive.items = [];
    await provider.uploadFile(FILE, 'again', null);
    expect(names(true)).toEqual([FOLDER]);
    expect((await provider.downloadFile(FILE)).dataStr).toBe('again');
  });

  it('reads on after an empty page', async () => {
    drive.hasEmptyFirstPage = true;
    const provider = create();
    await provider.uploadFile(FILE, 'a', null);
    expect((await create().downloadFile(FILE)).dataStr).toBe('a');
    expect(names(true)).toEqual([FOLDER]);
  });

  it('compares the revision of the file, not of an outdated list', async () => {
    const provider = create();
    const { rev } = await provider.uploadFile(FILE, 'a', null);
    drive.write(drive.items[1], 'remote change');
    drive.staleListMeta = { headRevisionId: rev };
    await expect(provider.uploadFile(FILE, 'b', rev)).rejects.toThrow(
      UploadRevToMatchMismatchAPIError,
    );
    expect(drive.items[1].body).toBe('remote change');
  });

  it('removes every copy of a file', async () => {
    const provider = create();
    await provider.uploadFile(FILE, 'a', null);
    drive.add(FILE, drive.items[0].id, 'copy');
    await provider.removeFile(FILE);
    expect(names(false)).toEqual([]);
    await expect(provider.removeFile(FILE)).rejects.toThrow(RemoteFileNotFoundAPIError);
  });

  it('asks to sign in when the token expired, without a request, and stays ready', async () => {
    const provider = create({ accessToken: 'token', expiresAt: Date.now() - 1 });
    await expect(provider.getFileRev(FILE)).rejects.toThrow(SignInRequiredSPError);
    expect(drive.requests).toEqual([]);
    expect(await provider.isReady()).toBe(true);
    expect(await create(null).isReady()).toBe(false);
  });

  it.each([
    [401, '', SignInRequiredSPError],
    [403, 'insufficientPermissions', SignInRequiredSPError],
    [403, 'userRateLimitExceeded', TooManyRequestsAPIError],
    [429, '', TooManyRequestsAPIError],
    [403, 'storageQuotaExceeded', HttpNotOkAPIError],
    [500, '', HttpNotOkAPIError],
  ])('maps HTTP %i %s', async (status, reason, expected) => {
    drive.respondWith = new Response(
      JSON.stringify({ error: { message: 'why', errors: [{ reason }] } }),
      { status },
    );
    await expect(create().getFileRev(FILE)).rejects.toThrow(expected);
  });

  it('fails the sign-in when the account is unknown', async () => {
    const helper = await create(null, async () => ({
      accessToken: 'new',
      expiresAt: 1,
    })).getAuthHelper();
    drive.respondWith = new Response('{}', { status: 500 });
    await expect(helper.signIn?.()).rejects.toThrow(HttpNotOkAPIError);
  });

  it('signs in with the account ID, or returns null when cancelled', async () => {
    const token = { accessToken: 'new', expiresAt: 1 };
    const signedIn = await create(null, async () => token).getAuthHelper();
    expect(await signedIn.signIn?.()).toEqual({ ...token, accountId: 'account-1' });
    const cancelled = await create(null, async () => null).getAuthHelper();
    expect(await cancelled.signIn?.()).toBeNull();
  });
});
