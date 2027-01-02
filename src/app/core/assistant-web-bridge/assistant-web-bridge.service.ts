import { inject, Injectable, signal } from '@angular/core';
import {
  AssistantAccessScope,
  normalizeScopes,
} from '../../../../electron/shared-with-frontend/assistant-access.model';
import { environment } from '../../../environments/environment';
import { LocalRestApiRouterService } from '../electron/local-rest-api-router.service';
import { Log } from '../log';
import { LS } from '../persistence/storage-keys.const';

/** Where tools/mcp-web-bridge/bridge.cjs listens. */
export const ASSISTANT_WEB_BRIDGE_URL = 'http://127.0.0.1:3877';
export const ASSISTANT_WEB_BRIDGE_RECONNECT_MS = 5000;

// Chrome renamed the permission; older versions know only the second name.
const LOCAL_ACCESS_PERMISSIONS = ['loopback-network', 'local-network-access'];

export interface AssistantWebAccess {
  isEnabled: boolean;
  scopes: AssistantAccessScope[];
  key: string;
}

export type AssistantWebBridgeStatus =
  | 'OFF'
  | 'WAITING'
  | 'CONNECTED'
  | 'DENIED'
  | 'UNAUTHORIZED'
  | 'BUSY';

interface BridgeRequest {
  requestId: number;
  message: unknown;
}

const createKey = (): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return 'sp_web_' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
};

const loadAccess = (): AssistantWebAccess => {
  let stored: Partial<AssistantWebAccess> | null = null;
  try {
    stored = JSON.parse(localStorage.getItem(LS.ASSISTANT_WEB_ACCESS) ?? 'null');
  } catch {
    // Unreadable settings grant nothing.
  }
  const key = typeof stored?.key === 'string' ? stored.key : '';
  return {
    isEnabled: stored?.isEnabled === true && !!key,
    scopes: normalizeScopes(stored?.scopes),
    key,
  };
};

const isLocalAccessDenied = async (): Promise<boolean> => {
  for (const name of LOCAL_ACCESS_PERMISSIONS) {
    try {
      const { state } = await navigator.permissions.query({
        name: name as PermissionName,
      });
      return state === 'denied';
    } catch {
      // Unknown to this browser.
    }
  }
  return false;
};

const wait = (ms: number, abortSignal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const finish = (): void => {
      clearTimeout(timer);
      abortSignal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    abortSignal.addEventListener('abort', finish);
  });

/**
 * Connects the web app to the assistant bridge on this computer and answers its
 * MCP requests. A page cannot listen on a port, so it holds a streaming request
 * to the bridge open and posts the answers back.
 *
 * Permissions are checked here, not in the bridge. While switched off, nothing
 * is requested from localhost.
 */
@Injectable({ providedIn: 'root' })
export class AssistantWebBridgeService {
  private readonly _router = inject(LocalRestApiRouterService);
  private readonly _access = signal<AssistantWebAccess>(loadAccess());
  private readonly _status = signal<AssistantWebBridgeStatus>('OFF');
  private _connection?: AbortController;

  readonly access = this._access.asReadonly();
  readonly status = this._status.asReadonly();

  init(): void {
    this._restart();
  }

  setEnabled(isEnabled: boolean): void {
    this._save({ isEnabled, key: this._access().key || createKey() });
    this._restart();
  }

  setScope(scope: AssistantAccessScope, isGranted: boolean): void {
    const { scopes } = this._access();
    this._save({
      scopes: normalizeScopes(
        isGranted ? [...scopes, scope] : scopes.filter((s) => s !== scope),
      ),
    });
    if (this._status() === 'CONNECTED') {
      void this._post('/tools-changed', {}).catch(() => undefined);
    }
  }

  replaceKey(): void {
    this._save({ key: createKey() });
    this._restart();
  }

  private _save(changes: Partial<AssistantWebAccess>): void {
    const next = { ...this._access(), ...changes };
    localStorage.setItem(LS.ASSISTANT_WEB_ACCESS, JSON.stringify(next));
    this._access.set(next);
  }

  private _restart(): void {
    this._connection?.abort();
    this._connection = undefined;
    if (!this._access().isEnabled) {
      this._status.set('OFF');
      return;
    }
    this._connection = new AbortController();
    this._status.set('WAITING');
    void this._keepConnected(this._connection.signal);
  }

  private async _keepConnected(abortSignal: AbortSignal): Promise<void> {
    while (!abortSignal.aborted) {
      const status = await this._connect(abortSignal);
      if (abortSignal.aborted) {
        return;
      }
      this._status.set(status);
      await wait(ASSISTANT_WEB_BRIDGE_RECONNECT_MS, abortSignal);
    }
  }

  /** Resolves once the connection failed or ended, to the status to show. */
  private async _connect(abortSignal: AbortSignal): Promise<AssistantWebBridgeStatus> {
    try {
      if (await isLocalAccessDenied()) {
        return 'DENIED';
      }
      if (abortSignal.aborted) {
        return 'OFF';
      }
      // ngsw-bypass: the service worker must not hold the endless response.
      const res = await fetch(`${ASSISTANT_WEB_BRIDGE_URL}/connect?ngsw-bypass=true`, {
        headers: this._authHeaders(),
        cache: 'no-store',
        signal: abortSignal,
      });
      if (res.status === 401) {
        return 'UNAUTHORIZED';
      }
      if (res.status === 409) {
        return 'BUSY';
      }
      if (!res.ok || !res.body) {
        return 'WAITING';
      }
      this._status.set('CONNECTED');
      await this._readRequests(res.body, abortSignal);
      return 'WAITING';
    } catch {
      // Also where a prompt the user just declined ends up.
      return (await isLocalAccessDenied()) ? 'DENIED' : 'WAITING';
    }
  }

  private async _readRequests(
    body: ReadableStream<Uint8Array>,
    abortSignal: AbortSignal,
  ): Promise<void> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done || abortSignal.aborted) {
        return;
      }
      const lines = (buffer + decoder.decode(value, { stream: true })).split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (line) {
          void this._answer(JSON.parse(line) as BridgeRequest, abortSignal);
        }
      }
    }
  }

  private async _answer(
    { requestId, message }: BridgeRequest,
    abortSignal: AbortSignal,
  ): Promise<void> {
    try {
      const { answerMcpMessage } = await import('./answer-mcp-message');
      const reply = await answerMcpMessage(
        message,
        // A closed connection grants nothing, also to calls already running.
        () => (abortSignal.aborted ? [] : this._access().scopes),
        this._router,
        environment.version,
      );
      if (!abortSignal.aborted) {
        await this._post('/reply', { requestId, reply });
      }
    } catch (error) {
      // The bridge reports the missing answer. Only the name: a message could
      // carry task content into the exportable log.
      Log.err('Assistant bridge: request failed', {
        name: error instanceof Error ? error.name : 'unknown',
      });
    }
  }

  private async _post(path: string, body: unknown): Promise<void> {
    await fetch(`${ASSISTANT_WEB_BRIDGE_URL}${path}?ngsw-bypass=true`, {
      method: 'POST',
      headers: { ...this._authHeaders(), ['Content-Type']: 'application/json' },
      body: JSON.stringify(body),
    });
  }

  private _authHeaders(): Record<string, string> {
    return { Authorization: `Bearer ${this._access().key}` };
  }
}
