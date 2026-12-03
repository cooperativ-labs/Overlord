import type { WeekDayType } from '@overlord/automations/scheduling-engine';
import type { MissionDetailDto, ScheduleDto } from '@overlord/contract';
import { CalendarDays, Loader2, Repeat, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';

import {
  buildDueDatetime,
  fromDateInputValue,
  isCompleteInputDate,
  parseDueDate,
  toDateInputValue
} from '../../lib/due-datetime.ts';
import {
  useClearMissionSchedule,
  useMissionSchedule,
  useUpdateMission,
  useUpsertMissionSchedule
} from '../../lib/queries.ts';
import { cn } from '../../lib/utils.ts';
import { Button } from '../ui/button.tsx';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover.tsx';
import { Switch } from '../ui/switch.tsx';

import { RecurrenceFields } from './RecurrenceFields.tsx';
import {
  createDefaultState,
  createStateFromInitialSchedule,
  getValidationMessage,
  normalizeDaysOfMonth,
  normalizeWeeksOfMonth,
  type ScheduleState,
  stateToInput
} from './schedule-editor-helpers.ts';
import { summarizeSchedule } from './schedule-utils.ts';
import { autoSaveStatusText, useAutoSave } from './use-auto-save.ts';

/** Typing in the date field waits this long for the next keystroke before saving. */
const TYPING_SAVE_DELAY_MS = 500;
/** Recurrence edits (weekday toggles, interval) are batched over this window. */
const SCHEDULE_SAVE_DELAY_MS = 600;

function stateFromScheduleDto(schedule: ScheduleDto): ScheduleState {
  return createStateFromInitialSchedule({
    periodType: schedule.periodType,
    periodInterval: schedule.periodInterval,
    daysOfWeek: schedule.daysOfWeek as WeekDayType[],
    daysOfMonth: schedule.daysOfMonth,
    weeksOfMonth: schedule.weeksOfMonth,
    timezone: schedule.timezone,
    nextStatusKey: schedule.nextStatusKey
  });
}

function normalizeState(state: ScheduleState): ScheduleState {
  return {
    ...state,
    daysOfMonth: normalizeDaysOfMonth(state.daysOfMonth),
    weeksOfMonth: normalizeWeeksOfMonth(state.weeksOfMonth)
  };
}

function sameState(left: ScheduleState | null, right: ScheduleState | null): boolean {
  if (!left || !right) return left === right;
  return JSON.stringify(normalizeState(left)) === JSON.stringify(normalizeState(right));
}

function sameDay(left: Date | undefined, right: Date | undefined): boolean {
  if (!left || !right) return left === right;
  return toDateInputValue(left) === toDateInputValue(right);
}

function addDays(days: number): Date {
  const date = new Date();
  date.setHours(0, 0, 0, 0);
  date.setDate(date.getDate() + days);
  return date;
}

/** `Mar 4`, or `Mar 4, 2027` outside the current year — short enough for the header pill. */
function formatTriggerDate(date: Date): string {
  const sameYear = date.getFullYear() === new Date().getFullYear();
  return new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' })
  }).format(date);
}

function formatLongDate(date: Date): string {
  return new Intl.DateTimeFormat(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric'
  }).format(date);
}

const QUICK_PICKS = [
  { label: 'Today', days: 0 },
  { label: 'Tomorrow', days: 1 },
  { label: 'Next week', days: 7 }
] as const;

/**
 * One header control for "when is this due" and "does it repeat". The trigger
 * shows the next due date (plus a repeat glyph when a schedule exists); the
 * popover saves every change as it is made — there is no Save button:
 *
 * - **Due** — the next due date. Picking or clearing a date saves it at once.
 *   While Repeat is on, a picked date overrides only the next occurrence.
 * - **Repeat** — switching it on saves a schedule (which sets the next due
 *   date); editing the recurrence saves after a short pause once it is valid;
 *   switching it off removes the schedule but keeps the shown due date.
 */
export function MissionDueDatePopover({ mission }: { mission: MissionDetailDto }) {
  const hasSchedule = mission.scheduleId !== null;
  const currentDueDatetime = mission.dueDatetime;
  const currentDate = parseDueDate(currentDueDatetime);

  const scheduleQ = useMissionSchedule(mission.id, { enabled: hasSchedule });
  const { mutateAsync: updateMission } = useUpdateMission(mission.id);
  const { mutateAsync: upsertSchedule } = useUpsertMissionSchedule(mission.id);
  const { mutateAsync: clearSchedule } = useClearMissionSchedule(mission.id);
  const autoSave = useAutoSave();

  const savedSchedule = useMemo(
    () =>
      hasSchedule && scheduleQ.data?.schedule
        ? stateFromScheduleDto(scheduleQ.data.schedule)
        : null,
    [hasSchedule, scheduleQ.data]
  );
  const scheduleLoading = hasSchedule && scheduleQ.isPending;

  const [open, setOpen] = useState(false);
  // A date picked in this popover that the mission does not reflect yet; null
  // shows the saved due date.
  const [draftDate, setDraftDate] = useState<{ value: Date | undefined } | null>(null);
  const [repeatOn, setRepeatOn] = useState(hasSchedule);
  const [draftSchedule, setDraftSchedule] = useState<ScheduleState | null>(savedSchedule);

  // Saves run after a delay and in order, so they read these refs rather than
  // the render that queued them.
  const dueDatetimeRef = useRef(currentDueDatetime);
  dueDatetimeRef.current = currentDueDatetime;
  const draftDateRef = useRef(draftDate);
  draftDateRef.current = draftDate;
  /** Whether the server holds a schedule once every queued save has run. */
  const scheduleExistsRef = useRef(hasSchedule);
  /** The schedule last saved (or loaded), so an unchanged draft is not re-saved. */
  const lastSavedScheduleRef = useRef<ScheduleState | null>(savedSchedule);

  // Each open starts from the saved values. The schedule half waits for the
  // saved schedule to load, and is seeded only once per open so a background
  // refetch never wipes in-progress edits.
  const scheduleSeededRef = useRef(false);

  function handleOpenChange(nextOpen: boolean) {
    setOpen(nextOpen);
    if (!nextOpen) {
      scheduleSeededRef.current = false;
      autoSave.flush();
      return;
    }
    setDraftDate(null);
    setRepeatOn(hasSchedule);
    scheduleExistsRef.current = hasSchedule;
    autoSave.reset();
  }

  useEffect(() => {
    if (!open || scheduleSeededRef.current || scheduleLoading) return;
    scheduleSeededRef.current = true;
    setDraftSchedule(savedSchedule);
    lastSavedScheduleRef.current = savedSchedule;
  }, [open, savedSchedule, scheduleLoading]);

  const validationMessage = repeatOn && draftSchedule ? getValidationMessage(draftSchedule) : null;
  const shownDate = draftDate ? draftDate.value : currentDate;

  function saveDate(next: Date | undefined) {
    return async () => {
      const current = dueDatetimeRef.current;
      const dueDatetime = next
        ? buildDueDatetime({ selectedDate: next, currentDueDatetime: current })
        : null;
      if (dueDatetime !== current) await updateMission({ dueDatetime });
    };
  }

  function pickDate(next: Date | undefined, delayMs = 0) {
    const draft = { value: next };
    setDraftDate(draft);
    if (next !== undefined && !isCompleteInputDate(next)) {
      autoSave.cancel('date');
      return;
    }
    autoSave.schedule(
      'date',
      async () => {
        await saveDate(next)();
        // Show the saved value again unless a newer pick replaced this one.
        if (draftDateRef.current === draft) setDraftDate(null);
      },
      delayMs
    );
  }

  function saveSchedule(next: ScheduleState) {
    if (getValidationMessage(next)) {
      autoSave.cancel('schedule');
      return;
    }
    autoSave.schedule(
      'schedule',
      async () => {
        if (scheduleExistsRef.current && sameState(next, lastSavedScheduleRef.current)) return;
        await upsertSchedule(stateToInput(normalizeState(next)));
        scheduleExistsRef.current = true;
        lastSavedScheduleRef.current = next;
        // The schedule sets the next due date; show that instead of a stale pick.
        setDraftDate(null);
      },
      SCHEDULE_SAVE_DELAY_MS
    );
  }

  function toggleRepeat(checked: boolean) {
    setRepeatOn(checked);
    if (checked) {
      const next = draftSchedule ?? savedSchedule ?? createDefaultState();
      setDraftSchedule(next);
      saveSchedule(next);
      autoSave.flush();
      return;
    }

    // Removing the schedule also clears the due date server-side, so put back
    // the date the popover was showing.
    const keptDueDatetime = draftDate
      ? draftDate.value
        ? buildDueDatetime({ selectedDate: draftDate.value, currentDueDatetime })
        : null
      : currentDueDatetime;
    autoSave.cancel('schedule');
    autoSave.schedule('schedule', async () => {
      if (!scheduleExistsRef.current) return;
      await clearSchedule();
      scheduleExistsRef.current = false;
      lastSavedScheduleRef.current = null;
      if (keptDueDatetime) await updateMission({ dueDatetime: keptDueDatetime });
    });
  }

  function changeSchedule(next: ScheduleState) {
    setDraftSchedule(next);
    saveSchedule(next);
  }

  const triggerSummary = savedSchedule ? summarizeSchedule(stateToInput(savedSchedule)) : null;
  const draftSummary =
    repeatOn && draftSchedule && !validationMessage
      ? summarizeSchedule(stateToInput(draftSchedule))
      : null;
  const triggerLabel = currentDate ? formatTriggerDate(currentDate) : 'Due date';
  const triggerTitle = [
    currentDate ? `Due ${formatLongDate(currentDate)}` : 'No due date',
    triggerSummary ? `Repeats: ${triggerSummary}` : null
  ]
    .filter(Boolean)
    .join(' · ');

  const dateHint = repeatOn
    ? 'Next occurrence. Picking a date overrides it once; the schedule continues after it.'
    : null;

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger
        render={
          <button
            type="button"
            aria-label={triggerTitle}
            title={triggerTitle}
            className={cn(
              'inline-flex h-7 max-w-[160px] shrink-0 items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium tabular-nums transition-colors hover:bg-accent',
              currentDate || hasSchedule
                ? 'border-sky-400/40 text-sky-700 dark:border-sky-500/30 dark:text-sky-300'
                : 'border-border text-muted-foreground hover:text-foreground'
            )}
          />
        }
      >
        <CalendarDays className="h-3.5 w-3.5 shrink-0" />
        <span className="truncate">{triggerLabel}</span>
        {hasSchedule ? (
          <Repeat className="h-3 w-3 shrink-0 text-violet-600 dark:text-violet-400" />
        ) : null}
      </PopoverTrigger>
      <PopoverContent align="end" className="w-[360px] p-0">
        <section className="flex flex-col gap-2 px-4 pt-3 pb-3">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-medium">{repeatOn ? 'Next due' : 'Due'}</h3>
            {shownDate ? (
              <span className="text-xs text-muted-foreground">{formatLongDate(shownDate)}</span>
            ) : null}
          </div>
          <div className="flex items-center gap-1.5">
            <input
              type="date"
              aria-label="Due date"
              value={shownDate ? toDateInputValue(shownDate) : ''}
              onChange={event => {
                // An empty field only clears through the clear button: a native
                // date input also reports empty while a date segment is mid-edit.
                if (!event.target.value) {
                  setDraftDate({ value: undefined });
                  autoSave.cancel('date');
                  return;
                }
                pickDate(fromDateInputValue(event.target.value), TYPING_SAVE_DELAY_MS);
              }}
              className="h-8 min-w-0 flex-1 rounded-md border border-input bg-background px-2.5 text-sm"
            />
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="h-8 w-8"
              aria-label="Clear due date"
              title="Clear due date"
              disabled={!shownDate && !currentDate}
              onClick={() => pickDate(undefined)}
            >
              <X className="h-3.5 w-3.5" />
            </Button>
          </div>
          <div className="flex gap-1">
            {QUICK_PICKS.map(pick => {
              const date = addDays(pick.days);
              return (
                <button
                  key={pick.label}
                  type="button"
                  onClick={() => pickDate(date)}
                  className={cn(
                    'rounded-full border px-2 py-0.5 text-[11px] transition-colors hover:bg-muted',
                    sameDay(shownDate, date)
                      ? 'border-primary bg-primary text-primary-foreground hover:bg-primary'
                      : 'border-input text-muted-foreground'
                  )}
                >
                  {pick.label}
                </button>
              );
            })}
          </div>
          {dateHint ? <p className="text-[11px] text-muted-foreground">{dateHint}</p> : null}
        </section>

        <section className="flex flex-col gap-3 border-t px-4 py-3">
          <div className="flex items-center justify-between gap-3">
            <span className="flex min-w-0 items-center gap-2">
              <Repeat className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
              <span className="flex min-w-0 flex-col">
                <span className="text-sm font-medium">Repeat</span>
                <span className="truncate text-[11px] text-muted-foreground">
                  {repeatOn
                    ? (draftSummary ?? 'Finish choosing when it repeats')
                    : 'Duplicate this mission on a schedule'}
                </span>
              </span>
            </span>
            <Switch
              checked={repeatOn}
              disabled={scheduleLoading}
              onCheckedChange={toggleRepeat}
              aria-label="Repeat"
            />
          </div>

          {scheduleLoading ? (
            <div className="flex justify-center py-4">
              <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
            </div>
          ) : repeatOn && draftSchedule ? (
            <RecurrenceFields
              schedule={draftSchedule}
              statuses={mission.statuses}
              onChange={changeSchedule}
            />
          ) : null}
        </section>

        <footer className="border-t px-4 py-2">
          <p
            role="status"
            aria-live="polite"
            className={cn(
              'text-[11px]',
              validationMessage || autoSave.status === 'error'
                ? 'text-destructive'
                : 'text-muted-foreground'
            )}
          >
            {validationMessage ?? autoSaveStatusText(autoSave.status)}
          </p>
        </footer>
      </PopoverContent>
    </Popover>
  );
}
