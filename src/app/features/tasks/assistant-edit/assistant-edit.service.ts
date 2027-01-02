import { inject, Injectable } from '@angular/core';
import { Store } from '@ngrx/store';
import {
  AssistantEditRequest,
  AssistantEditResult,
  AssistantEditStatus,
} from '../../../../../electron/shared-with-frontend/assistant-access.model';
import { TaskLog } from '../../../core/log';
import { HydrationStateService } from '../../../op-log/apply/hydration-state.service';
import { OperationCaptureService } from '../../../op-log/capture/operation-capture.service';
import { OperationWriteFlushService } from '../../../op-log/sync/operation-write-flush.service';
import { TaskSharedActions } from '../../../root-store/meta/task-shared.actions';
import { dateStrToUtcDate } from '../../../util/date-str-to-utc-date';
import { isPluginIssueProvider } from '../../issue/issue.model';
import { selectEnabledIssueProviders } from '../../issue/store/issue-provider.selectors';
import { parseDueTime, toLocalTimestamp } from '../agent-capture/capture-schedule';
import { selectTaskEntities } from '../store/task.selectors';
import { Task } from '../task.model';
import { TaskSchedulingService } from '../task-scheduling.service';
import { TaskService } from '../task.service';

/**
 * Changes an existing task for an assistant, through the actions the UI uses.
 *
 * Refuses a change that would reach an outside service: two-way issue sync and
 * calendar time blocks push local edits, so a steered assistant could publish
 * private content. "updated" is only claimed once the change was saved, as in
 * AssistantCaptureService.
 */
@Injectable({ providedIn: 'root' })
export class AssistantEditService {
  private readonly _store = inject(Store);
  private readonly _taskService = inject(TaskService);
  private readonly _taskSchedulingService = inject(TaskSchedulingService);
  private readonly _hydrationState = inject(HydrationStateService);
  private readonly _operationCapture = inject(OperationCaptureService);
  private readonly _writeFlush = inject(OperationWriteFlushService);
  private readonly _taskEntities = this._store.selectSignal(selectTaskEntities);
  private readonly _issueProviders = this._store.selectSignal(
    selectEnabledIssueProviders,
  );

  async edit(request: AssistantEditRequest): Promise<AssistantEditResult> {
    // No await between these checks and the dispatch, so sync cannot start
    // applying remote operations in between.
    const refusal = this._getRefusal(request);
    if (refusal) {
      return { status: refusal };
    }
    const task = this._taskEntities()[request.id] as Task;
    TaskLog.log('assistantEdit', { taskId: task.id });
    if (request.schedule) {
      this._schedule(task, request.schedule);
    } else if (request.update) {
      this._update(task, request.update);
    }

    try {
      await this._writeFlush.flushPendingWrites();
    } catch {
      return { status: 'OUTCOME_UNKNOWN' };
    }
    return {
      status: this._operationCapture.hasUnrecoveredPersistFailure()
        ? 'OUTCOME_UNKNOWN'
        : 'updated',
    };
  }

  private _getRefusal({
    id,
    schedule,
    update,
  }: AssistantEditRequest): AssistantEditStatus | undefined {
    if (this._hydrationState.isApplyingRemoteOps()) {
      return 'APP_BUSY';
    }
    if (this._operationCapture.hasUnrecoveredPersistFailure()) {
      return 'PERSIST_DEGRADED';
    }
    const entities = this._taskEntities();
    const task = Object.hasOwn(entities, id) ? entities[id] : undefined;
    if (!task) {
      return 'TASK_NOT_FOUND';
    }
    // Completing a task can also complete its parent, and a parent's state
    // shows on its subtasks, so a link on any of them counts.
    const affected = [
      task,
      ...[task.parentId, ...task.subTaskIds].map((relatedId) =>
        relatedId ? entities[relatedId] : undefined,
      ),
    ].filter((t): t is Task => !!t);
    if (affected.some((t) => !!t.issueId)) {
      return 'LINKED_TASK';
    }
    const isPlanned =
      !!schedule?.dueDate || affected.some((t) => !!t.dueWithTime || !!t.dueDay);
    if (isPlanned && this._isWritingCalendarBlocks()) {
      return 'CALENDAR_TASK';
    }
    if (update?.estimateMinutes !== undefined && task.subTaskIds.length > 0) {
      return 'HAS_SUBTASKS';
    }
    return undefined;
  }

  private _isWritingCalendarBlocks(): boolean {
    return this._issueProviders().some(
      (provider) =>
        isPluginIssueProvider(provider.issueProviderKey) &&
        'pluginConfig' in provider &&
        !!provider.pluginConfig?.['isAutoTimeBlock'],
    );
  }

  private _schedule(
    task: Task,
    schedule: NonNullable<AssistantEditRequest['schedule']>,
  ): void {
    if (schedule.dueDate === null) {
      if (task.dueDay || task.dueWithTime) {
        this._store.dispatch(TaskSharedActions.unscheduleTask({ id: task.id }));
      }
      return;
    }
    const time = parseDueTime(schedule.dueTime);
    if (!time) {
      this._taskSchedulingService.scheduleForDay(
        task,
        dateStrToUtcDate(schedule.dueDate),
      );
      return;
    }
    const due = toLocalTimestamp(schedule.dueDate, time);
    if (due !== task.dueWithTime) {
      this._taskSchedulingService.scheduleAtTime(task, due);
    }
  }

  private _update(
    task: Task,
    { title, isDone, estimateMinutes }: NonNullable<AssistantEditRequest['update']>,
  ): void {
    const changes: Partial<Task> = {
      ...(title === undefined || title === task.title ? {} : { title }),
      // Completing a done task again would move its completion date.
      ...(isDone === undefined || isDone === task.isDone ? {} : { isDone }),
      ...(estimateMinutes === undefined ? {} : { timeEstimate: estimateMinutes * 60000 }),
    };
    if (Object.keys(changes).length > 0) {
      // The title is untrusted input, so its short syntax must not be parsed.
      this._taskService.update(task.id, changes, true);
    }
  }
}
