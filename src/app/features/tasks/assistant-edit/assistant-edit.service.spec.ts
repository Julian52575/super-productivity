import { TestBed } from '@angular/core/testing';
import { MockStore, provideMockStore } from '@ngrx/store/testing';
import {
  ASSISTANT_EDIT_PATH,
  AssistantEditRequest,
} from '../../../../../electron/shared-with-frontend/assistant-access.model';
import { HydrationStateService } from '../../../op-log/apply/hydration-state.service';
import { OperationCaptureService } from '../../../op-log/capture/operation-capture.service';
import { OperationWriteFlushService } from '../../../op-log/sync/operation-write-flush.service';
import { TaskSharedActions } from '../../../root-store/meta/task-shared.actions';
import { IssueProvider } from '../../issue/issue.model';
import { selectEnabledIssueProviders } from '../../issue/store/issue-provider.selectors';
import { selectTaskEntities } from '../store/task.selectors';
import { DEFAULT_TASK, Task } from '../task.model';
import { TaskSchedulingService } from '../task-scheduling.service';
import { TaskService } from '../task.service';
import { AssistantEditService } from './assistant-edit.service';
import { LocalRestApiAssistantEditRoutesService } from './local-rest-api-assistant-edit-routes.service';

describe('AssistantEditService', () => {
  let service: AssistantEditService;
  let store: MockStore;
  let dispatchSpy: jasmine.Spy;
  let taskService: jasmine.SpyObj<TaskService>;
  let scheduling: jasmine.SpyObj<TaskSchedulingService>;
  let hydration: jasmine.SpyObj<HydrationStateService>;
  let capture: jasmine.SpyObj<OperationCaptureService>;
  let flush: jasmine.SpyObj<OperationWriteFlushService>;

  const setTasks = (...tasks: Partial<Task>[]): void => {
    store.overrideSelector(
      selectTaskEntities,
      Object.fromEntries(
        tasks.map((task) => [task.id, { ...DEFAULT_TASK, ...task } as Task]),
      ),
    );
    store.refreshState();
  };
  const setTimeBlocks = (isAutoTimeBlock: boolean): void => {
    store.overrideSelector(selectEnabledIssueProviders, [
      {
        id: 'cal',
        isEnabled: true,
        issueProviderKey: 'plugin:google-calendar-provider',
        pluginConfig: { isAutoTimeBlock },
      } as unknown as IssueProvider,
    ]);
    store.refreshState();
  };
  const expectNothingChanged = (): void => {
    expect(dispatchSpy).not.toHaveBeenCalled();
    expect(taskService.update).not.toHaveBeenCalled();
    expect(scheduling.scheduleForDay).not.toHaveBeenCalled();
    expect(scheduling.scheduleAtTime).not.toHaveBeenCalled();
  };
  const editTitle = { id: 'a', update: { title: 'New #tag' } };
  const planDay = { id: 'a', schedule: { dueDate: '2026-03-04' } };

  beforeEach(() => {
    taskService = jasmine.createSpyObj('TaskService', ['update']);
    scheduling = jasmine.createSpyObj('TaskSchedulingService', [
      'scheduleForDay',
      'scheduleAtTime',
    ]);
    hydration = jasmine.createSpyObj('HydrationStateService', ['isApplyingRemoteOps']);
    hydration.isApplyingRemoteOps.and.returnValue(false);
    capture = jasmine.createSpyObj('OperationCaptureService', [
      'hasUnrecoveredPersistFailure',
    ]);
    capture.hasUnrecoveredPersistFailure.and.returnValue(false);
    flush = jasmine.createSpyObj('OperationWriteFlushService', ['flushPendingWrites']);
    flush.flushPendingWrites.and.resolveTo();
    TestBed.configureTestingModule({
      providers: [
        provideMockStore({
          selectors: [
            { selector: selectTaskEntities, value: {} },
            { selector: selectEnabledIssueProviders, value: [] },
          ],
        }),
        { provide: TaskService, useValue: taskService },
        { provide: TaskSchedulingService, useValue: scheduling },
        { provide: HydrationStateService, useValue: hydration },
        { provide: OperationCaptureService, useValue: capture },
        { provide: OperationWriteFlushService, useValue: flush },
      ],
    });
    store = TestBed.inject(MockStore);
    dispatchSpy = spyOn(store, 'dispatch');
    service = TestBed.inject(AssistantEditService);
    setTasks({ id: 'a', title: 'Old' });
  });

  it('makes one update and never parses the title', async () => {
    const result = await service.edit({
      id: 'a',
      update: { title: 'New #tag', isDone: true, estimateMinutes: 30 },
    });

    expect(result.status).toBe('updated');
    expect(taskService.update).toHaveBeenCalledOnceWith(
      'a',
      { title: 'New #tag', isDone: true, timeEstimate: 1800000 },
      true,
    );
  });

  it('does not complete a done task again', async () => {
    setTasks({ id: 'a', isDone: true });
    expect((await service.edit({ id: 'a', update: { isDone: true } })).status).toBe(
      'updated',
    );
    expectNothingChanged();
  });

  it('plans a day on the local calendar, like the context menu', async () => {
    await service.edit(planDay);

    const [task, date] = scheduling.scheduleForDay.calls.mostRecent().args;
    expect(task.id).toBe('a');
    expect([date.getFullYear(), date.getMonth(), date.getDate()]).toEqual([2026, 2, 4]);
  });

  it('plans a time in the local time zone', async () => {
    await service.edit({
      id: 'a',
      schedule: { dueDate: '2026-03-04', dueTime: '09:30' },
    });
    expect(scheduling.scheduleAtTime.calls.mostRecent().args[1]).toBe(
      new Date(2026, 2, 4, 9, 30).getTime(),
    );
  });

  it('removes a date only when there is one', async () => {
    const unschedule: AssistantEditRequest = { id: 'a', schedule: { dueDate: null } };
    await service.edit(unschedule);
    expectNothingChanged();

    setTasks({ id: 'a', dueDay: '2026-03-04' });
    await service.edit(unschedule);
    expect(dispatchSpy).toHaveBeenCalledOnceWith(
      TaskSharedActions.unscheduleTask({ id: 'a' }),
    );
  });

  it('refuses a task that is linked itself or through its parent or a subtask', async () => {
    const linked = { issueId: '1', issueType: 'GITHUB' } as Partial<Task>;
    for (const tasks of [
      [{ id: 'a', ...linked }],
      [
        { id: 'a', parentId: 'p' },
        { id: 'p', subTaskIds: ['a'], ...linked },
      ],
      [
        { id: 'a', subTaskIds: ['s'] },
        { id: 's', parentId: 'a', ...linked },
      ],
    ]) {
      setTasks(...tasks);
      expect((await service.edit(editTitle)).status).toBe('LINKED_TASK');
    }
    expectNothingChanged();
  });

  it('refuses changes that would be written to a calendar', async () => {
    setTimeBlocks(true);
    expect((await service.edit(planDay)).status).toBe('CALENDAR_TASK');
    setTasks({ id: 'a', dueWithTime: 1 });
    expect((await service.edit(editTitle)).status).toBe('CALENDAR_TASK');
    expectNothingChanged();

    setTasks({ id: 'a' });
    expect((await service.edit(editTitle)).status).toBe('updated');
    setTimeBlocks(false);
    expect((await service.edit(planDay)).status).toBe('updated');
  });

  it('refuses unknown tasks and estimates on a parent', async () => {
    expect((await service.edit({ id: 'constructor', update: {} })).status).toBe(
      'TASK_NOT_FOUND',
    );
    setTasks({ id: 'a', subTaskIds: ['s'] }, { id: 's', parentId: 'a' });
    expect((await service.edit({ id: 'a', update: { estimateMinutes: 5 } })).status).toBe(
      'HAS_SUBTASKS',
    );
    expectNothingChanged();
  });

  it('changes nothing while synced changes are applied or saving is broken', async () => {
    hydration.isApplyingRemoteOps.and.returnValue(true);
    expect((await service.edit(editTitle)).status).toBe('APP_BUSY');
    hydration.isApplyingRemoteOps.and.returnValue(false);
    capture.hasUnrecoveredPersistFailure.and.returnValue(true);
    expect((await service.edit(editTitle)).status).toBe('PERSIST_DEGRADED');
    expectNothingChanged();
  });

  it('does not claim success when the change was not saved', async () => {
    flush.flushPendingWrites.and.rejectWith(new Error('disk'));
    expect((await service.edit(editTitle)).status).toBe('OUTCOME_UNKNOWN');
    flush.flushPendingWrites.and.resolveTo();
    capture.hasUnrecoveredPersistFailure.and.returnValues(false, true);
    expect((await service.edit(editTitle)).status).toBe('OUTCOME_UNKNOWN');
  });

  it('is only reachable for assistant calls', async () => {
    const routes = TestBed.inject(LocalRestApiAssistantEditRoutesService);
    const request = {
      requestId: 'r',
      method: 'POST',
      path: ASSISTANT_EDIT_PATH,
      query: {},
      body: editTitle,
    };
    expect(await routes.handle(request)).toBeUndefined();
    expectNothingChanged();
    expect((await routes.handle({ ...request, source: 'mcp' }))?.body).toEqual({
      ok: true,
      data: { status: 'updated' },
    });
  });
});
