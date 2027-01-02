/**
 * Assistant access: an opt-in MCP endpoint at /mcp on the local REST API
 * listener. Everything here is device-local and owned by the Electron main
 * process; none of it is part of the synced config.
 */

export const ASSISTANT_ACCESS_PATH = '/mcp';

export const ASSISTANT_ACCESS_SCOPES = [
  'tasks:read',
  'tasks:read_notes',
  'tasks:capture',
  'tasks:edit',
  'tasks:track',
] as const;

export type AssistantAccessScope = (typeof ASSISTANT_ACCESS_SCOPES)[number];

/**
 * Keeps only known scopes, in canonical order, and drops notes access when
 * summary access is missing — notes are only reachable through a task read.
 */
export const normalizeScopes = (input: unknown): AssistantAccessScope[] => {
  if (!Array.isArray(input)) {
    return [];
  }
  const requested = ASSISTANT_ACCESS_SCOPES.filter((scope) => input.includes(scope));
  return requested.includes('tasks:read')
    ? requested
    : requested.filter((scope) => scope !== 'tasks:read_notes');
};

export interface AssistantAccessState {
  isEnabled: boolean;
  scopes: AssistantAccessScope[];
  hasCredential: boolean;
  /** Whether the shared loopback listener is up. */
  isListening: boolean;
  error?: 'PORT_IN_USE' | 'PERMISSION_DENIED' | 'UNKNOWN';
}

export interface AssistantAccessCredentialResult {
  /** Shown once; only a verifier is kept on disk. */
  credential: string;
  state: AssistantAccessState;
}

/**
 * Internal renderer route for capture. Main only forwards it for MCP calls and
 * marks them `source: 'mcp'`; the renderer rejects it from any other source, so
 * it is not reachable through the REST API.
 */
export const ASSISTANT_CAPTURE_PATH = '/assistant/capture';

// A capture waits for the op to reach IndexedDB, which can take longer than the
// REST API's 15s budget when many writes are queued.
export const ASSISTANT_CAPTURE_TIMEOUT_MS = 45000;

export type AssistantCaptureResult =
  | { status: 'created'; id: string }
  | {
      status: 'APP_BUSY' | 'PERSIST_DEGRADED' | 'OUTCOME_UNKNOWN' | 'TAG_NOT_FOUND';
      id?: string;
    };

/** Internal renderer route for edits; reserved for MCP calls like the capture route. */
export const ASSISTANT_EDIT_PATH = '/assistant/edit';

/** Exactly one of the two, so that one call is one change the user can follow. */
export interface AssistantEditRequest {
  id: string;
  /** `dueDate: null` removes the date; without `dueTime` a timed task keeps its time. */
  schedule?: { dueDate: string; dueTime?: string } | { dueDate: null };
  update?: { title?: string; isDone?: boolean; estimateMinutes?: number };
}

export type AssistantEditStatus =
  | 'updated'
  | 'APP_BUSY'
  | 'PERSIST_DEGRADED'
  | 'OUTCOME_UNKNOWN'
  | 'TASK_NOT_FOUND'
  | 'LINKED_TASK'
  | 'CALENDAR_TASK'
  | 'HAS_SUBTASKS';

export interface AssistantEditResult {
  status: AssistantEditStatus;
}
