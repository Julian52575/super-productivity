import { inject, Injectable } from '@angular/core';
import { Store } from '@ngrx/store';
import { Task, TaskReminderOptionId, TaskWithSubTasks } from './task.model';
import { TaskService } from './task.service';
import { TaskSharedActions } from '../../root-store/meta/task-shared.actions';
import { GlobalConfigService } from '../config/global-config.service';
import { DEFAULT_GLOBAL_CONFIG } from '../config/default-global-config.const';
import { DateService } from '../../core/date/date.service';
import { combineDateAndTime } from '../../util/combine-date-and-time';
import { getDbDateStr } from '../../util/get-db-date-str';
import { PlannerActions } from '../planner/store/planner.actions';
import { getRemindAtForPickedTime } from './util/remind-option-to-milliseconds';

/**
 * Scheduling a task with a due time and reminder. Thin wrappers around the
 * `TaskSharedActions` schedule actions; `addAndSchedule` adds via `TaskService` first.
 */
@Injectable({
  providedIn: 'root',
})
export class TaskSchedulingService {
  private readonly _store = inject(Store);
  private readonly _taskService = inject(TaskService);
  private readonly _globalConfigService = inject(GlobalConfigService);
  private readonly _dateService = inject(DateService);

  async addAndSchedule(
    title: string | null,
    additional: Partial<Task> = {},
    due: number,
    remindCfg?: TaskReminderOptionId,
    isIgnoreShortSyntax = false,
  ): Promise<string> {
    const id = this._taskService.add(
      title,
      undefined,
      additional,
      undefined,
      isIgnoreShortSyntax,
    );
    const task = await this._taskService.getByIdOnce$(id).toPromise();
    this.scheduleTask(
      task,
      due,
      remindCfg ?? this._defaultRemindOption(),
      false,
      // an import takes over the time of its issue
      !!additional.issueId,
    );
    return id;
  }

  scheduleTask(
    task: Task | TaskWithSubTasks,
    due: number,
    remindCfg: TaskReminderOptionId,
    isMoveToBacklog: boolean = false,
    isIndirectDateChange: boolean = false,
  ): void {
    this._store.dispatch(
      TaskSharedActions.scheduleTaskWithTime({
        task,
        dueWithTime: due,
        remindAt: getRemindAtForPickedTime(due, remindCfg),
        isMoveToBacklog,
        ...(isIndirectDateChange ? { isIndirectDateChange } : {}),
      }),
    );
  }

  /**
   * Plans the task for the calendar day of `date`, as the context menu's quick
   * dates do: a timed task keeps its time. Returns false, without a change, when
   * the task is already planned for that day.
   */
  scheduleForDay(task: Task, date: Date): boolean {
    const day = getDbDateStr(date);
    const isToday = day === this._dateService.todayStr();

    // Adding a task timed for today to today only clears its reminder.
    if (isToday && task.dueWithTime && this._dateService.isToday(task.dueWithTime)) {
      this.addToToday(task);
    } else if (task.dueDay === day) {
      return false;
    } else if (task.dueWithTime) {
      const due = combineDateAndTime(
        date,
        new Date(task.dueWithTime),
        this._dateService.getStartOfNextDayDiffMs(),
      );
      this.scheduleAtTime(task, due.getTime());
    } else if (isToday) {
      this.addToToday(task);
    } else {
      this._store.dispatch(
        PlannerActions.planTaskForDay({ task, day, isShowSnack: true }),
      );
    }
    return true;
  }

  /** Plans the task for `due`, with the user's default reminder. */
  scheduleAtTime(task: Task, due: number): void {
    this.scheduleTask(task, due, this._defaultRemindOption(), false);
  }

  addToToday(task: Task): void {
    this._store.dispatch(
      TaskSharedActions.planTasksForToday({
        taskIds: [task.id],
        today: this._dateService.todayStr(),
        startOfNextDayDiffMs: this._dateService.getStartOfNextDayDiffMs(),
        parentTaskMap: { [task.id]: task.parentId },
        isShowSnack: true,
      }),
    );
  }

  private _defaultRemindOption(): TaskReminderOptionId {
    return (
      this._globalConfigService.cfg()?.reminder.defaultTaskRemindOption ??
      DEFAULT_GLOBAL_CONFIG.reminder.defaultTaskRemindOption!
    );
  }

  reScheduleTask({
    task,
    due,
    remindCfg,
    isMoveToBacklog = false,
  }: {
    task: Task;
    due: number;
    remindCfg: TaskReminderOptionId;
    isMoveToBacklog: boolean;
  }): void {
    this._store.dispatch(
      TaskSharedActions.reScheduleTaskWithTime({
        task,
        dueWithTime: due,
        remindAt: getRemindAtForPickedTime(due, remindCfg),
        isMoveToBacklog,
      }),
    );
  }
}
