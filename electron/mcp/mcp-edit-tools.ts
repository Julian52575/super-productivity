import {
  ASSISTANT_CAPTURE_TIMEOUT_MS,
  ASSISTANT_EDIT_PATH,
  AssistantAccessScope,
  AssistantEditRequest,
  AssistantEditStatus,
} from '../shared-with-frontend/assistant-access.model';
import {
  DUE_DATE_PATTERN,
  DUE_TIME_PATTERN,
  ESTIMATE_MINUTES_MAX,
  validateCaptureSchedule,
  validateEstimate,
} from './capture-args';
import { McpToolResult } from './mcp-protocol';
import {
  describeTool,
  fail,
  failFromRenderer,
  findUnknownArg,
  forwardSafely,
  ForwardToRenderer,
  invalid,
  isRecord,
  isToolResult,
  MAX_TITLE_CHARS,
  ok,
  optionalBoolean,
  optionalId,
  optionalString,
  RendererReply,
  ToolSpec,
} from './mcp-tool-kit';

/**
 * The tools that change existing tasks. Tasks whose changes would reach an
 * issue tracker or calendar are refused by the renderer, so a steered assistant
 * cannot publish anything; that is also why these are not open-world. Notes
 * cannot be written: reads are cut, so writing them back could lose text.
 */

const EDIT_HINTS = { readOnly: false, destructive: true, idempotent: true } as const;

const NOT_EDITABLE_NOTE =
  'Tasks linked to an issue tracker or shown in a connected calendar cannot be changed. ' +
  'There is no undo.';

const EDIT_MESSAGES: Record<Exclude<AssistantEditStatus, 'updated'>, string> = {
  APP_BUSY: 'Super Productivity is syncing. Nothing was changed; retry in a few seconds.',
  PERSIST_DEGRADED:
    'Super Productivity cannot save right now. Nothing was changed; ask the user to check the app.',
  OUTCOME_UNKNOWN:
    'The change may or may not have been saved. Check the task before retrying.',
  TASK_NOT_FOUND: 'No active task has this id.',
  LINKED_TASK:
    'This task, its parent or a subtask is linked to an issue tracker. Ask the user to change it.',
  CALENDAR_TASK:
    'This change would alter an event in a connected calendar. Ask the user to make it.',
  HAS_SUBTASKS: "A parent's estimate is the sum of its subtasks. Set it on a subtask.",
};

const edit = async (
  request: AssistantEditRequest,
  forward: ForwardToRenderer,
  getScopes: () => readonly AssistantAccessScope[],
): Promise<McpToolResult> => {
  // The edit route knows every loaded task; this lookup hides those of
  // archived projects, as the read tools do.
  const lookup = await forwardSafely(forward, {
    method: 'GET',
    path: `/tasks/${request.id}`,
    query: { source: 'active' },
  });
  if (isToolResult(lookup)) {
    return lookup;
  }
  if (!lookup.body.ok) {
    return failFromRenderer(lookup);
  }
  if (!getScopes().includes('tasks:edit')) {
    // Revoked (or access switched off) during the lookup.
    return fail('NOT_PERMITTED', 'This connection may not use this tool.');
  }

  let reply: RendererReply;
  try {
    reply = await forward({
      method: 'POST',
      path: ASSISTANT_EDIT_PATH,
      body: request,
      source: 'mcp',
      timeoutMs: ASSISTANT_CAPTURE_TIMEOUT_MS,
    });
  } catch {
    // The change may already have been dispatched: never claim it was not.
    return fail('OUTCOME_UNKNOWN', EDIT_MESSAGES.OUTCOME_UNKNOWN);
  }
  if (!reply.body.ok || !isRecord(reply.body.data)) {
    return failFromRenderer(reply);
  }
  const { status } = reply.body.data;
  if (status === 'updated') {
    return ok({ id: request.id, status });
  }
  const code = status as keyof typeof EDIT_MESSAGES;
  return EDIT_MESSAGES[code]
    ? fail(code, EDIT_MESSAGES[code])
    : fail('OUTCOME_UNKNOWN', EDIT_MESSAGES.OUTCOME_UNKNOWN);
};

const scheduleTask: ToolSpec = {
  scope: 'tasks:edit',
  definition: {
    name: 'schedule_task',
    ...describeTool('Reschedule task', EDIT_HINTS),
    description:
      'Plans an existing task for a day, moves it to another day or time, or removes its date. ' +
      'Without dueTime, a task that has a time keeps it on the new day. Does not change the ' +
      `deadline or how a recurring task repeats. ${NOT_EDITABLE_NOTE}`,
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'The task id.' },
        dueDate: {
          type: ['string', 'null'],
          description:
            "The day to work on the task, as YYYY-MM-DD in the user's local calendar, " +
            'or null to remove the date and time.',
          pattern: DUE_DATE_PATTERN,
        },
        dueTime: {
          type: 'string',
          description:
            "Optional start time on dueDate, as 24-hour HH:MM in the user's local time zone.",
          pattern: DUE_TIME_PATTERN,
        },
      },
      required: ['id', 'dueDate'],
      additionalProperties: false,
    },
  },
  run: async (args, _scopes, forward, getScopes) => {
    const unknownArg = findUnknownArg(args, ['id', 'dueDate', 'dueTime']);
    if (unknownArg) {
      return invalid(unknownArg);
    }
    const id = optionalId(args, 'id');
    if (id === undefined || id instanceof Error) {
      return invalid('id must be a task id');
    }
    const { dueDate, dueTime } = args;
    if (dueDate === null) {
      return dueTime === undefined
        ? edit({ id, schedule: { dueDate: null } }, forward, getScopes)
        : invalid('dueTime requires dueDate');
    }
    const due = validateCaptureSchedule({ dueDate, dueTime });
    if (typeof due === 'string') {
      return invalid(due);
    }
    if (due.dueDate === undefined) {
      return invalid('dueDate must be a calendar day as YYYY-MM-DD, or null');
    }
    const schedule = {
      dueDate: due.dueDate,
      ...(due.dueTime === undefined ? {} : { dueTime: due.dueTime }),
    };
    return edit({ id, schedule }, forward, getScopes);
  },
};

const updateTask: ToolSpec = {
  scope: 'tasks:edit',
  definition: {
    name: 'update_task',
    ...describeTool('Edit task', EDIT_HINTS),
    description:
      'Renames an existing task, completes or reopens it, or sets its time estimate. Pass only ' +
      'what should change. The title is stored exactly as written: #tags, +projects and dates ' +
      'in it are not parsed. Use schedule_task for dates. Notes cannot be changed. ' +
      NOT_EDITABLE_NOTE,
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'The task id.' },
        title: { type: 'string', minLength: 1, maxLength: MAX_TITLE_CHARS },
        isDone: {
          type: 'boolean',
          description:
            'true completes the task, false reopens it. Completing the last open subtask ' +
            'can complete its parent.',
        },
        estimateMinutes: {
          type: 'integer',
          description: `Estimate of the work in whole minutes, 1 to ${ESTIMATE_MINUTES_MAX}.`,
          minimum: 1,
          maximum: ESTIMATE_MINUTES_MAX,
        },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  run: async (args, _scopes, forward, getScopes) => {
    const unknownArg = findUnknownArg(args, ['id', 'title', 'isDone', 'estimateMinutes']);
    if (unknownArg) {
      return invalid(unknownArg);
    }
    const id = optionalId(args, 'id');
    if (id === undefined || id instanceof Error) {
      return invalid('id must be a task id');
    }
    const title = optionalString(args, 'title', MAX_TITLE_CHARS);
    if (title instanceof Error || (title !== undefined && !title.trim())) {
      return invalid(
        `title must be a non-empty string of at most ${MAX_TITLE_CHARS} characters`,
      );
    }
    const isDone = optionalBoolean(args, 'isDone');
    if (isDone instanceof Error) {
      return invalid(isDone.message);
    }
    const estimateMinutes = validateEstimate(args.estimateMinutes);
    if (typeof estimateMinutes === 'string') {
      return invalid(estimateMinutes);
    }
    const update = {
      ...(title === undefined ? {} : { title: title.trim() }),
      ...(isDone === undefined ? {} : { isDone }),
      ...(estimateMinutes === undefined ? {} : { estimateMinutes }),
    };
    if (Object.keys(update).length === 0) {
      return invalid('Pass at least one of title, isDone and estimateMinutes');
    }
    return edit({ id, update }, forward, getScopes);
  },
};

export const EDIT_TOOLS: ToolSpec[] = [scheduleTask, updateTask];
