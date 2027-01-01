import type { SyncLogger } from '@sp/sync-core';
import type { WebFetchFactory } from '../../platform/web-fetch-factory';
import type { SyncCredentialStorePort } from '../../credential-store-port';
import type {
  FileDownloadResponse,
  FileRevResponse,
  FileSyncProvider,
  SyncProviderAuthHelper,
} from '../../provider-types';
import {
  HttpNotOkAPIError,
  NoRevAPIError,
  RemoteFileNotFoundAPIError,
  SignInRequiredSPError,
  TooManyRequestsAPIError,
  UploadRevToMatchMismatchAPIError,
} from '../../errors';
import { assertUploadedSizeMatches } from '../verify-upload-size';
import type { GoogleDriveAccessToken, GoogleDrivePrivateCfg } from './google-drive.model';

export const PROVIDER_ID_GOOGLE_DRIVE = 'GoogleDrive' as const;

export interface GoogleDriveDeps {
  logger: SyncLogger;
  webFetch: WebFetchFactory;
  credentialStore: SyncCredentialStorePort<
    typeof PROVIDER_ID_GOOGLE_DRIVE,
    GoogleDrivePrivateCfg
  >;
  /** Interactive sign-in; `null` when the user cancels it. */
  requestAccessToken: () => Promise<GoogleDriveAccessToken | null>;
}

const API = 'https://www.googleapis.com/drive/v3';
const FILES_URL = `${API}/files`;
const UPLOAD_URL = 'https://www.googleapis.com/upload/drive/v3/files';
const FOLDER_MIME_TYPE = 'application/vnd.google-apps.folder';
const ITEM_FIELDS = 'id,headRevisionId,size,createdTime';
const EXPIRY_SKEW_MS = 60_000;
const RATE_LIMIT_REASONS: ReadonlySet<string> = new Set([
  'rateLimitExceeded',
  'userRateLimitExceeded',
]);

interface DriveItem {
  id: string;
  headRevisionId?: string;
  /** Drive sends int64 values as strings. */
  size?: string;
  createdTime?: string;
}

interface DriveErrorBody {
  error?: { message?: string; errors?: { reason?: string }[] };
}

const quote = (value: string): string =>
  `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

/**
 * Stores the sync files in one app-created folder, using the `drive.file` scope:
 * the app sees no other files of the user.
 *
 * Drive API v3 has no conditional write, so `uploadFile` can only compare the
 * revision right before it writes. Two devices writing within that moment can
 * overwrite each other; the sync adapter detects missing own uploads afterwards.
 */
export class GoogleDrive implements FileSyncProvider<
  typeof PROVIDER_ID_GOOGLE_DRIVE,
  GoogleDrivePrivateCfg
> {
  readonly id = PROVIDER_ID_GOOGLE_DRIVE;
  readonly isUploadForcePossible = true;
  readonly maxConcurrentRequests = 4;
  readonly privateCfg: GoogleDriveDeps['credentialStore'];

  /** Keyed by account, so a folder is never reused after an account switch. */
  private _folder: { accountKey: string; id: string } | null = null;

  constructor(
    private readonly _cfg: { folderName: string },
    private readonly _deps: GoogleDriveDeps,
  ) {
    this.privateCfg = _deps.credentialStore;
  }

  /** Also true with an expired token, so that the next sync can ask to sign in again. */
  async isReady(): Promise<boolean> {
    return !!(await this.privateCfg.load())?.accessToken;
  }

  async setPrivateCfg(privateCfg: GoogleDrivePrivateCfg): Promise<void> {
    await this.privateCfg.setComplete(privateCfg);
  }

  async getAuthHelper(): Promise<SyncProviderAuthHelper> {
    return {
      signIn: async () => {
        const token = await this._deps.requestAccessToken();
        return token && { ...token, accountId: await this._getAccountId(token) };
      },
    };
  }

  async getFileRev(targetPath: string): Promise<FileRevResponse> {
    return { rev: this._rev(await this._findFileOrThrow(targetPath)) };
  }

  async downloadFile(targetPath: string): Promise<FileDownloadResponse> {
    // Read before the content: if the file changes in between, the revision is the
    // older one and the next upload is refused instead of overwriting the change.
    const file = await this._findFileOrThrow(targetPath);
    const response = await this._request(`${FILES_URL}/${file.id}?alt=media`);
    return { rev: this._rev(file), dataStr: await response.text() };
  }

  async uploadFile(
    targetPath: string,
    dataStr: string,
    revToMatch: string | null,
    isForceOverwrite = false,
  ): Promise<FileRevResponse> {
    const existing = await this._findFile(targetPath);
    if (!isForceOverwrite && (existing ? this._rev(existing) : null) !== revToMatch) {
      throw new UploadRevToMatchMismatchAPIError('Google Drive revision mismatch');
    }
    const saved = existing
      ? await this._updateFile(existing.id, dataStr)
      : await this._createFile(targetPath, dataStr);
    assertUploadedSizeMatches(
      dataStr,
      saved.size === undefined ? undefined : Number(saved.size),
      targetPath,
    );
    return { rev: this._rev(saved) };
  }

  async removeFile(targetPath: string): Promise<void> {
    const files = await this._findFiles(targetPath);
    if (!files.length) {
      throw new RemoteFileNotFoundAPIError(targetPath);
    }
    // All of them: names are not unique, and a leftover copy would take its place.
    for (const file of files) {
      await this._deleteItem(file.id);
    }
  }

  private async _updateFile(id: string, dataStr: string): Promise<DriveItem> {
    const response = await this._request(
      `${UPLOAD_URL}/${id}?uploadType=media&fields=${ITEM_FIELDS}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'text/plain; charset=UTF-8' }, // eslint-disable-line @typescript-eslint/naming-convention
        body: dataStr,
      },
    );
    return (await response.json()) as DriveItem;
  }

  private async _createFile(name: string, dataStr: string): Promise<DriveItem> {
    const folderId = (await this._getFolderId()) ?? (await this._createFolder());
    const boundary = `sp-${crypto.randomUUID()}`;
    const metadata = JSON.stringify({ name, parents: [folderId] });
    const response = await this._request(
      `${UPLOAD_URL}?uploadType=multipart&fields=${ITEM_FIELDS}`,
      {
        method: 'POST',
        headers: { 'Content-Type': `multipart/related; boundary=${boundary}` }, // eslint-disable-line @typescript-eslint/naming-convention
        body:
          `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n` +
          `--${boundary}\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n${dataStr}\r\n` +
          `--${boundary}--`,
      },
    );
    const created = (await response.json()) as DriveItem;

    // Names are not unique, so a concurrent first upload leaves two files.
    const [winner] = await this._findFiles(name);
    if (winner && winner.id !== created.id) {
      await this._deleteItem(created.id);
      throw new UploadRevToMatchMismatchAPIError(
        'Google Drive file created concurrently',
      );
    }
    return created;
  }

  private async _findFileOrThrow(name: string): Promise<DriveItem> {
    const file = await this._findFile(name);
    if (!file) {
      throw new RemoteFileNotFoundAPIError(name);
    }
    return file;
  }

  private async _findFile(name: string): Promise<DriveItem | undefined> {
    const [file] = await this._findFiles(name);
    if (!file) {
      return undefined;
    }
    // The file list may lag behind, so read the revision from the file itself.
    const response = await this._request(`${FILES_URL}/${file.id}?fields=${ITEM_FIELDS}`);
    return (await response.json()) as DriveItem;
  }

  private async _findFiles(name: string): Promise<DriveItem[]> {
    const wasFolderCached = !!this._folder;
    const folderId = await this._getFolderId();
    let files: DriveItem[] = [];
    if (folderId) {
      try {
        files = await this._list(
          `${quote(folderId)} in parents and name=${quote(name)} and mimeType!='${FOLDER_MIME_TYPE}'`,
        );
      } catch (e) {
        // Drive may answer 404 for a parent that no longer exists.
        if (!(e instanceof RemoteFileNotFoundAPIError)) {
          throw e;
        }
      }
    }
    if (!files.length && wasFolderCached) {
      // The cached folder may have been deleted or replaced meanwhile.
      this._folder = null;
      return this._findFiles(name);
    }
    return files;
  }

  /** Not limited to the root, so the user can move the folder. */
  private async _getFolderId(): Promise<string | null> {
    const cfg = await this.privateCfg.load();
    const accountKey = cfg?.accountId ?? cfg?.accessToken ?? '';
    if (this._folder?.accountKey !== accountKey) {
      const [folder] = await this._list(
        `name=${quote(this._cfg.folderName)} and mimeType='${FOLDER_MIME_TYPE}' and 'me' in owners`,
      );
      this._folder = folder ? { accountKey, id: folder.id } : null;
    }
    return this._folder?.id ?? null;
  }

  private async _createFolder(): Promise<string> {
    const response = await this._request(`${FILES_URL}?fields=${ITEM_FIELDS}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' }, // eslint-disable-line @typescript-eslint/naming-convention
      body: JSON.stringify({
        name: this._cfg.folderName,
        mimeType: FOLDER_MIME_TYPE,
        parents: ['root'],
      }),
    });
    const created = (await response.json()) as DriveItem;
    const folderId = (await this._getFolderId()) ?? created.id;
    if (folderId !== created.id) {
      // Another device created it at the same time; ours is still empty.
      await this._deleteItem(created.id);
    }
    return folderId;
  }

  /** Oldest first, so that every device picks the same one of several equal names. */
  private async _list(query: string): Promise<DriveItem[]> {
    const params = new URLSearchParams({
      q: `${query} and trashed=false`,
      fields: `nextPageToken,files(${ITEM_FIELDS})`,
      spaces: 'drive',
    });
    const files: DriveItem[] = [];
    // Drive may return empty pages before the last one.
    for (let pageToken: string | undefined = ''; pageToken !== undefined; ) {
      if (pageToken) {
        params.set('pageToken', pageToken);
      }
      const response = await this._request(`${FILES_URL}?${params}`);
      const page = (await response.json()) as {
        files: DriveItem[];
        nextPageToken?: string;
      };
      files.push(...page.files);
      pageToken = page.nextPageToken;
    }
    const sortKey = (item: DriveItem): string => `${item.createdTime ?? ''} ${item.id}`;
    return files.sort((a, b) => (sortKey(a) < sortKey(b) ? -1 : 1));
  }

  private async _deleteItem(id: string): Promise<void> {
    await this._request(`${FILES_URL}/${id}`, { method: 'DELETE' });
  }

  private _rev(item: DriveItem): string {
    if (!item.headRevisionId) {
      throw new NoRevAPIError('Google Drive file has no headRevisionId');
    }
    return item.headRevisionId;
  }

  /**
   * Fails the sign-in when Drive does not answer: without the ID, an hourly renewal
   * would count as another account and reset the sync position.
   */
  private async _getAccountId({ accessToken }: GoogleDriveAccessToken): Promise<string> {
    const response = await this._deps.webFetch()(
      `${API}/about?fields=user(permissionId)`,
      { headers: { Authorization: `Bearer ${accessToken}` } },
    );
    if (!response.ok) {
      return this._throwForResponse(response);
    }
    const about = (await response.json()) as { user?: { permissionId?: string } };
    if (!about.user?.permissionId) {
      throw new Error('Google Drive returned no account ID');
    }
    return about.user.permissionId;
  }

  private async _request(url: string, init: RequestInit = {}): Promise<Response> {
    const cfg = await this.privateCfg.load();
    if (!cfg?.accessToken || (cfg.expiresAt ?? 0) - EXPIRY_SKEW_MS <= Date.now()) {
      throw new SignInRequiredSPError();
    }
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${cfg.accessToken}`);
    const response = await this._deps.webFetch()(url, {
      ...init,
      headers,
      cache: 'no-store',
    });
    if (response.ok) {
      return response;
    }
    return this._throwForResponse(response);
  }

  private async _throwForResponse(response: Response): Promise<never> {
    const { status } = response;
    const body = await response.text();
    let error: DriveErrorBody['error'];
    try {
      error = (JSON.parse(body) as DriveErrorBody | null)?.error;
    } catch {
      // Not Drive's own answer, e.g. a proxy error page.
    }
    const reason = error?.errors?.[0]?.reason ?? '';
    this._deps.logger.normal('[GoogleDrive] Request failed', { status, reason });

    if (status === 401 || reason === 'insufficientPermissions') {
      throw new SignInRequiredSPError();
    }
    if (status === 404) {
      throw new RemoteFileNotFoundAPIError();
    }
    if (status === 429 || RATE_LIMIT_REASONS.has(reason)) {
      throw new TooManyRequestsAPIError({ status });
    }
    const httpError = new HttpNotOkAPIError(response, body);
    if (error?.message) {
      httpError.detail = error.message.slice(0, 300);
    }
    throw httpError;
  }
}
