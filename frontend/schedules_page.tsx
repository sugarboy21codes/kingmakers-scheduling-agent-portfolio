"use client";

import { useCallback, useEffect, useState } from "react";

import { Modal } from "@/components/ui/modal";
import {
  Field,
  FormError,
  PrimaryButton,
  SecondaryButton,
  TextInput,
} from "@/components/ui/form";
import { api, ApiError } from "@/lib/api";
import type {
  AssignmentConfidence,
  Employee,
  GenerateScheduleResult,
  Schedule,
  ScheduleStatus,
  Shift,
} from "@/lib/types";

/** Render an ISO datetime as a readable local string, or em-dash if absent. */
function formatDateTime(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export default function SchedulesPage() {
  const [schedules, setSchedules] = useState<Schedule[]>([]);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [shifts, setShifts] = useState<Shift[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [creating, setCreating] = useState(false);
  const [selected, setSelected] = useState<Schedule | null>(null);

  // Employees + shifts are loaded alongside schedules so the generation result
  // (which returns only UUIDs) can be rendered with human-readable names.
  const load = useCallback(async () => {
    try {
      const [scheds, emps, shfts] = await Promise.all([
        api.schedules.list(),
        api.employees.list(),
        api.shifts.list(),
      ]);
      setSchedules(scheds);
      setEmployees(emps);
      setShifts(shfts);
      setLoadError(null);
    } catch (err) {
      setLoadError(
        err instanceof ApiError ? err.message : "Failed to load schedules.",
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void (async () => {
      await load();
    })();
  }, [load]);

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Schedules</h1>
          <p className="mt-1 text-sm text-black/50 dark:text-white/50">
            Create a week, then let the agent generate the assignments.
          </p>
        </div>
        <PrimaryButton onClick={() => setCreating(true)}>
          Create Schedule
        </PrimaryButton>
      </div>

      {loading ? (
        <TableSkeleton />
      ) : loadError ? (
        <div className="rounded-lg border border-red-600/30 bg-red-600/5 px-4 py-8 text-center">
          <p className="text-sm text-red-700 dark:text-red-400">{loadError}</p>
          <button
            onClick={() => {
              setLoading(true);
              void load();
            }}
            className="mt-2 text-sm font-medium underline"
          >
            Retry
          </button>
        </div>
      ) : schedules.length === 0 ? (
        <EmptyState onAdd={() => setCreating(true)} />
      ) : (
        <div className="overflow-hidden rounded-lg border border-black/10 dark:border-white/15">
          <table className="w-full text-sm">
            <thead className="border-b border-black/10 bg-black/[0.02] text-left text-xs uppercase tracking-wide text-black/50 dark:border-white/15 dark:bg-white/[0.03] dark:text-white/50">
              <tr>
                <th className="px-4 py-2.5 font-medium">Week of</th>
                <th className="px-4 py-2.5 font-medium">Status</th>
                <th className="px-4 py-2.5 font-medium">Generated</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-black/5 dark:divide-white/10">
              {schedules.map((s) => (
                <tr
                  key={s.id}
                  onClick={() => setSelected(s)}
                  className="cursor-pointer transition-colors hover:bg-black/[0.03] dark:hover:bg-white/[0.04]"
                >
                  <td className="px-4 py-3 font-medium">{s.week_start_date}</td>
                  <td className="px-4 py-3">
                    <ScheduleStatusBadge status={s.status} />
                  </td>
                  <td className="px-4 py-3 text-black/70 dark:text-white/70">
                    {formatDateTime(s.generated_at)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {creating && (
        <CreateScheduleModal
          onClose={() => setCreating(false)}
          onCreated={(sched) => {
            setSchedules((prev) => [...prev, sched]);
            setCreating(false);
          }}
        />
      )}

      {selected && (
        <ScheduleDetailModal
          schedule={selected}
          employees={employees}
          shifts={shifts}
          onClose={() => setSelected(null)}
          onUpdated={(updated) => {
            setSchedules((prev) =>
              prev.map((s) => (s.id === updated.id ? updated : s)),
            );
            setSelected(updated);
          }}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------

function CreateScheduleModal({
  onClose,
  onCreated,
}: {
  onClose: () => void;
  onCreated: (s: Schedule) => void;
}) {
  const [weekStartDate, setWeekStartDate] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      onCreated(
        await api.schedules.create({ week_start_date: weekStartDate }),
      );
    } catch (err) {
      setError(
        err instanceof ApiError ? err.message : "Failed to create schedule.",
      );
      setSubmitting(false);
    }
  };

  return (
    <Modal open onClose={onClose} title="Create Schedule">
      <form onSubmit={submit} className="space-y-4">
        <Field label="Week start date" htmlFor="week_start_date" required>
          <TextInput
            id="week_start_date"
            type="date"
            required
            value={weekStartDate}
            onChange={(e) => setWeekStartDate(e.target.value)}
          />
        </Field>

        <FormError message={error} />
        <div className="flex justify-end gap-2">
          <SecondaryButton type="button" onClick={onClose} disabled={submitting}>
            Cancel
          </SecondaryButton>
          <PrimaryButton type="submit" disabled={submitting}>
            {submitting ? "Creating…" : "Create"}
          </PrimaryButton>
        </div>
      </form>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Detail + generation — the agent's value is visible here
// ---------------------------------------------------------------------------

function ScheduleDetailModal({
  schedule,
  employees,
  shifts,
  onClose,
  onUpdated,
}: {
  schedule: Schedule;
  employees: Employee[];
  shifts: Shift[];
  onClose: () => void;
  onUpdated: (s: Schedule) => void;
}) {
  // Track the schedule locally so a status transition immediately reflects in
  // the badge, the timestamps, and which action button shows next.
  const [sched, setSched] = useState(schedule);
  const [generating, setGenerating] = useState(false);
  const [result, setResult] = useState<GenerateScheduleResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const handleTransitioned = (updated: Schedule) => {
    setSched(updated);
    onUpdated(updated);
  };

  const generate = async () => {
    setError(null);
    setGenerating(true);
    try {
      setResult(await api.schedules.generate(sched.id));
    } catch (err) {
      setError(
        err instanceof ApiError ? err.message : "Failed to generate schedule.",
      );
    } finally {
      setGenerating(false);
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      title={`Schedule — week of ${sched.week_start_date}`}
    >
      <ScheduleStatusActions schedule={sched} onTransitioned={handleTransitioned} />

      <dl className="mt-5 grid grid-cols-[auto_1fr] gap-x-6 gap-y-3 text-sm">
        <DetailRow label="Week of" value={sched.week_start_date} />
        <DetailRow label="Generated" value={formatDateTime(sched.generated_at)} />
        <DetailRow label="Approved" value={formatDateTime(sched.approved_at)} />
        <DetailRow label="Published" value={formatDateTime(sched.published_at)} />
      </dl>

      <div className="mt-5 flex items-center justify-between gap-2 border-t border-black/10 pt-4 dark:border-white/15">
        <p className="text-sm text-black/50 dark:text-white/50">
          Run the AI agent to assign employees to this week&apos;s shifts.
        </p>
        <PrimaryButton type="button" onClick={generate} disabled={generating}>
          {generating ? "Generating…" : result ? "Regenerate" : "Generate Schedule"}
        </PrimaryButton>
      </div>

      <FormError message={error} />

      {generating && !result && (
        <p className="mt-4 text-sm text-black/60 dark:text-white/60">
          The agent is evaluating constraints and assigning shifts. This can take
          a few seconds…
        </p>
      )}

      {result && (
        <GenerationResult
          result={result}
          employees={employees}
          shifts={shifts}
          scheduleId={sched.id}
          weekStartDate={sched.week_start_date}
        />
      )}

      <div className="mt-6 flex justify-end">
        <SecondaryButton type="button" onClick={onClose}>
          Close
        </SecondaryButton>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Status badge + transition action (submit / approve / publish)
// ---------------------------------------------------------------------------

interface TransitionAction {
  label: string;
  loadingLabel: string;
  run: (id: string) => Promise<Schedule>;
  /** Solid button color matching the target status badge. */
  buttonClass: string;
  /** Present when the action needs an explicit confirmation step. */
  confirm?: string;
}

/** The single forward action available from the given status, or null (terminal). */
function actionForStatus(status: ScheduleStatus): TransitionAction | null {
  switch (status) {
    case "draft":
      return {
        label: "Submit for Approval",
        loadingLabel: "Submitting…",
        run: api.schedules.submit,
        buttonClass: "bg-amber-500 text-white hover:bg-amber-600",
      };
    case "pending_approval":
      return {
        label: "Approve Schedule",
        loadingLabel: "Approving…",
        run: api.schedules.approve,
        buttonClass: "bg-blue-600 text-white hover:bg-blue-700",
      };
    case "approved":
      return {
        label: "Publish Schedule",
        loadingLabel: "Publishing…",
        run: api.schedules.publish,
        buttonClass: "bg-green-600 text-white hover:bg-green-700",
        confirm: "Are you sure? This will finalize the schedule.",
      };
    default:
      return null; // published — terminal
  }
}

function ScheduleStatusActions({
  schedule,
  onTransitioned,
}: {
  schedule: Schedule;
  onTransitioned: (s: Schedule) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);

  const action = actionForStatus(schedule.status);

  const run = async () => {
    if (!action) return;
    setError(null);
    setBusy(true);
    try {
      const updated = await action.run(schedule.id);
      setConfirming(false);
      onTransitioned(updated);
    } catch (err) {
      setError(
        err instanceof ApiError ? err.message : "Action failed. Please try again.",
      );
    } finally {
      setBusy(false);
    }
  };

  const onPrimaryClick = () => {
    if (action?.confirm) {
      setConfirming(true);
    } else {
      void run();
    }
  };

  return (
    <div className="rounded-lg border border-black/10 p-4 dark:border-white/15">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <span className="text-sm text-black/50 dark:text-white/50">Status</span>
          <ScheduleStatusBadge status={schedule.status} />
        </div>

        {action ? (
          !confirming && (
            <button
              type="button"
              onClick={onPrimaryClick}
              disabled={busy}
              className={`rounded-md px-3 py-1.5 text-sm font-medium transition-colors disabled:opacity-50 ${action.buttonClass}`}
            >
              {busy ? action.loadingLabel : action.label}
            </button>
          )
        ) : (
          <span className="text-xs text-black/50 dark:text-white/50">
            Finalized — no further actions.
          </span>
        )}
      </div>

      {action?.confirm && confirming && (
        <div className="mt-3 rounded-md border border-amber-500/30 bg-amber-500/5 p-3">
          <p className="text-sm">{action.confirm}</p>
          <div className="mt-2 flex gap-2">
            <button
              type="button"
              onClick={() => void run()}
              disabled={busy}
              className={`rounded-md px-3 py-1.5 text-sm font-medium transition-colors disabled:opacity-50 ${action.buttonClass}`}
            >
              {busy ? action.loadingLabel : "Confirm & Publish"}
            </button>
            <SecondaryButton
              type="button"
              onClick={() => setConfirming(false)}
              disabled={busy}
            >
              Cancel
            </SecondaryButton>
          </div>
        </div>
      )}

      {error && (
        <p className="mt-2 text-sm text-red-600 dark:text-red-400">{error}</p>
      )}
    </div>
  );
}

// Matches a v4-style UUID anywhere inside a free-text string (agent messages and
// unmet-shift reasons embed raw shift/employee UUIDs, e.g. "Employee <uuid> would
// exceed max_hours_per_week"). Global + case-insensitive so every id is replaced.
const UUID_RE =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

function GenerationResult({
  result,
  employees,
  shifts,
  scheduleId,
  weekStartDate,
}: {
  result: GenerateScheduleResult;
  employees: Employee[];
  shifts: Shift[];
  scheduleId: string;
  weekStartDate: string;
}) {
  const { summary, assignments, unmet_shifts, warnings } = result;

  const employeeName = (id: string): string => {
    const e = employees.find((emp) => emp.id === id);
    return e ? `${e.first_name} ${e.last_name}` : "Unknown employee";
  };
  const shiftName = (id: string): string => {
    const s = shifts.find((sh) => sh.id === id);
    return s ? s.name : "Unknown shift";
  };

  // Replace every UUID embedded in a free-text string with the matching employee
  // or shift name (employees first, then shifts; unknown ids are left as-is).
  const resolveNames = (text: string): string =>
    text.replace(UUID_RE, (id) => {
      const e = employees.find((emp) => emp.id === id);
      if (e) return `${e.first_name} ${e.last_name}`;
      const s = shifts.find((sh) => sh.id === id);
      if (s) return s.name;
      return id;
    });

  return (
    <div className="mt-5 space-y-5">
      {/* Summary block */}
      <div className="rounded-lg border border-black/10 bg-black/[0.02] p-4 dark:border-white/15 dark:bg-white/[0.03]">
        <div className="grid grid-cols-3 gap-3 text-center">
          <Stat label="Shifts" value={summary.total_shifts} />
          <Stat label="Filled" value={summary.filled} tone="good" />
          <Stat
            label="Unfilled"
            value={summary.unfilled}
            tone={summary.unfilled > 0 ? "bad" : "muted"}
          />
        </div>
        <div className="mt-4 space-y-1 text-xs text-black/60 dark:text-white/60">
          <p>
            <span className="font-medium text-black/80 dark:text-white/80">
              Priorities:
            </span>{" "}
            {summary.optimization_priorities_used.join(", ") || "—"}
          </p>
          {summary.used_default_priorities && (
            <p>
              Using default priorities
              {summary.default_reason ? ` (${summary.default_reason})` : ""}.
            </p>
          )}
        </div>
      </div>

      {/* Assignments */}
      <Section title="Assignments" count={assignments.length}>
        {assignments.length === 0 ? (
          <EmptyNote>No assignments were produced.</EmptyNote>
        ) : (
          <ul className="space-y-2">
            {assignments.map((a, i) => (
              <li
                key={`${a.shift_id}-${a.employee_id}-${i}`}
                className="rounded-md border border-black/10 px-3 py-2 dark:border-white/15"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-medium">
                    {shiftName(a.shift_id)}
                  </span>
                  <ConfidenceBadge confidence={a.confidence} />
                </div>
                <p className="mt-0.5 text-sm text-black/70 dark:text-white/70">
                  {employeeName(a.employee_id)}
                </p>
                {a.notes && (
                  <p className="mt-1 text-xs text-black/50 dark:text-white/50">
                    {a.notes}
                  </p>
                )}
              </li>
            ))}
          </ul>
        )}
      </Section>

      {/* Unmet shifts */}
      {unmet_shifts.length > 0 && (
        <Section title="Unmet shifts" count={unmet_shifts.length} tone="bad">
          <ul className="space-y-2">
            {unmet_shifts.map((u, i) => (
              <li
                key={`${u.shift_id}-${i}`}
                className="rounded-md border border-red-600/20 bg-red-600/5 px-3 py-2"
              >
                <p className="text-sm font-medium">
                  {u.shift_id ? shiftName(u.shift_id) : "Unidentified shift"}
                </p>
                <p className="mt-0.5 text-sm text-black/70 dark:text-white/70">
                  {resolveNames(u.reason)}
                </p>
                {u.suggested_action && (
                  <p className="mt-1 text-xs text-black/50 dark:text-white/50">
                    Suggested: {resolveNames(u.suggested_action)}
                  </p>
                )}
              </li>
            ))}
          </ul>
        </Section>
      )}

      {/* Warnings */}
      {warnings.length > 0 && (
        <Section title="Warnings" count={warnings.length} tone="warn">
          <ul className="space-y-2">
            {warnings.map((w, i) => (
              <li
                key={`${w.type}-${i}`}
                className="rounded-md border border-amber-500/30 bg-amber-500/5 px-3 py-2"
              >
                <p className="text-sm">
                  <span className="font-medium">{resolveNames(w.message)}</span>
                </p>
                <p className="mt-0.5 text-xs text-black/50 dark:text-white/50">
                  {w.type}
                  {w.employee_id ? ` · ${employeeName(w.employee_id)}` : ""}
                </p>
              </li>
            ))}
          </ul>
        </Section>
      )}

      {/* At-a-glance weekly grid — the print/export-friendly view */}
      <WeeklyGrid
        assignments={assignments}
        shifts={shifts}
        scheduleId={scheduleId}
        weekStartDate={weekStartDate}
        employeeName={employeeName}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Weekly schedule grid
//
// A Monday–Sunday board showing each shift as a block in its day column with
// the assigned employees and the time range. Designed to read cleanly on screen
// and when printed/exported.
// ---------------------------------------------------------------------------

const WEEKDAYS = [
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
  "Sunday",
];

/** Parse a "YYYY-MM-DD" date as local midnight (avoids UTC off-by-one). */
function parseLocalDate(d: string): Date {
  const [y, m, day] = d.split("-").map(Number);
  return new Date(y, m - 1, day);
}

/** Monday-first column index (0 = Mon … 6 = Sun) for a JS Date. */
function mondayIndex(d: Date): number {
  const js = d.getDay(); // 0 = Sun
  return js === 0 ? 6 : js - 1;
}

function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

function WeeklyGrid({
  assignments,
  shifts,
  scheduleId,
  weekStartDate,
  employeeName,
}: {
  assignments: GenerateScheduleResult["assignments"];
  shifts: Shift[];
  scheduleId: string;
  weekStartDate: string;
  employeeName: (id: string) => string;
}) {
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  // Column header dates + week window, derived from the Monday of the schedule's
  // week (week_start_date is the Monday by convention; this is robust regardless).
  const weekStart = parseLocalDate(weekStartDate);
  const monday = new Date(weekStart);
  monday.setDate(weekStart.getDate() - mondayIndex(weekStart));
  const weekEnd = new Date(monday);
  weekEnd.setDate(monday.getDate() + 7);

  // Show every shift in this week — assigned ones (so a partially staffed shift
  // still appears) plus any that fall in the week window (so unstaffed shifts
  // surface as visible gaps rather than vanishing). Grouped by start weekday.
  const assignedShiftIds = new Set(assignments.map((a) => a.shift_id));
  const weekShifts = shifts.filter((s) => {
    if (assignedShiftIds.has(s.id)) return true;
    const start = new Date(s.start_datetime);
    return !Number.isNaN(start.getTime()) && start >= monday && start < weekEnd;
  });

  // Map each Monday-first column to the shifts that start on that weekday.
  const columns: Shift[][] = WEEKDAYS.map(() => []);
  for (const s of weekShifts) {
    const start = new Date(s.start_datetime);
    if (Number.isNaN(start.getTime())) continue;
    columns[mondayIndex(start)].push(s);
  }
  for (const col of columns) {
    col.sort(
      (a, b) =>
        new Date(a.start_datetime).getTime() -
        new Date(b.start_datetime).getTime(),
    );
  }

  const employeesForShift = (shiftId: string): string[] =>
    assignments
      .filter((a) => a.shift_id === shiftId)
      .map((a) => employeeName(a.employee_id));

  // Download the server-rendered .xlsx (employee-centric grid). The workbook is
  // built by the backend export endpoint; here we just stream the blob to a
  // temporary link, naming it from the Content-Disposition header when present.
  const downloadExcel = async () => {
    setDownloadError(null);
    setDownloading(true);
    try {
      const { blob, filename } = await api.schedules.export(scheduleId);
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename ?? `schedule-week-of-${weekStartDate}.xlsx`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      setDownloadError(
        err instanceof ApiError
          ? err.message
          : "Failed to download the schedule.",
      );
    } finally {
      setDownloading(false);
    }
  };

  const hasShifts = weekShifts.length > 0;

  return (
    <div>
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">Weekly schedule</h3>
        <div className="flex flex-col items-end gap-1">
          <button
            type="button"
            onClick={downloadExcel}
            disabled={!hasShifts || downloading}
            className="inline-flex items-center gap-1.5 rounded-md border border-black/15 px-2.5 py-1.5 text-xs font-medium transition-colors hover:bg-black/5 disabled:opacity-50 dark:border-white/20 dark:hover:bg-white/10"
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M12 3v12m0 0 4-4m-4 4-4-4M5 21h14" />
            </svg>
            {downloading ? "Downloading…" : "Download Excel"}
          </button>
          {downloadError && (
            <p className="text-[11px] text-red-600 dark:text-red-400">
              {downloadError}
            </p>
          )}
        </div>
      </div>
      <div className="overflow-x-auto rounded-lg border border-black/10 dark:border-white/15">
        <div className="grid min-w-[840px] grid-cols-7 divide-x divide-black/10 dark:divide-white/15">
          {WEEKDAYS.map((day, i) => {
            const date = new Date(monday);
            date.setDate(monday.getDate() + i);
            return (
              <div key={day} className="flex flex-col">
                <div className="border-b border-black/10 bg-black/[0.02] px-2 py-2 text-center dark:border-white/15 dark:bg-white/[0.03]">
                  <p className="text-xs font-semibold uppercase tracking-wide">
                    {day}
                  </p>
                  <p className="text-[11px] text-black/40 dark:text-white/40">
                    {date.toLocaleDateString(undefined, {
                      month: "short",
                      day: "numeric",
                    })}
                  </p>
                </div>
                <div className="flex-1 space-y-2 p-2">
                  {columns[i].length === 0 ? (
                    <p className="px-1 py-4 text-center text-[11px] text-black/30 dark:text-white/30">
                      —
                    </p>
                  ) : (
                    columns[i].map((s) => {
                      const names = employeesForShift(s.id);
                      return (
                        <div
                          key={s.id}
                          className="rounded-md border border-black/10 bg-background p-2 shadow-sm dark:border-white/15"
                        >
                          <p className="text-xs font-semibold leading-tight">
                            {s.name}
                          </p>
                          <p className="mt-0.5 text-[11px] text-black/50 dark:text-white/50">
                            {formatTime(s.start_datetime)} –{" "}
                            {formatTime(s.end_datetime)}
                          </p>
                          <ul className="mt-1.5 space-y-0.5">
                            {names.length === 0 ? (
                              <li className="text-[11px] italic text-black/40 dark:text-white/40">
                                Unstaffed
                              </li>
                            ) : (
                              names.map((n, j) => (
                                <li
                                  key={`${s.id}-${j}`}
                                  className="truncate rounded bg-black/[0.04] px-1.5 py-0.5 text-[11px] dark:bg-white/[0.06]"
                                >
                                  {n}
                                </li>
                              ))
                            )}
                          </ul>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Shared bits
// ---------------------------------------------------------------------------

function Section({
  title,
  count,
  tone = "neutral",
  children,
}: {
  title: string;
  count: number;
  tone?: "neutral" | "bad" | "warn";
  children: React.ReactNode;
}) {
  const dot =
    tone === "bad"
      ? "bg-red-500"
      : tone === "warn"
        ? "bg-amber-500"
        : "bg-black/30 dark:bg-white/40";
  return (
    <div>
      <h3 className="mb-2 flex items-center gap-2 text-sm font-semibold">
        <span className={`h-1.5 w-1.5 rounded-full ${dot}`} />
        {title}
        <span className="text-black/40 dark:text-white/40">({count})</span>
      </h3>
      {children}
    </div>
  );
}

function Stat({
  label,
  value,
  tone = "neutral",
}: {
  label: string;
  value: number;
  tone?: "neutral" | "good" | "bad" | "muted";
}) {
  const color =
    tone === "good"
      ? "text-green-700 dark:text-green-400"
      : tone === "bad"
        ? "text-red-700 dark:text-red-400"
        : "text-foreground";
  return (
    <div>
      <p className={`text-2xl font-semibold tabular-nums ${color}`}>{value}</p>
      <p className="text-xs uppercase tracking-wide text-black/50 dark:text-white/50">
        {label}
      </p>
    </div>
  );
}

const CONFIDENCE_STYLES: Record<AssignmentConfidence, string> = {
  high: "bg-green-600/10 text-green-700 dark:text-green-400",
  medium: "bg-amber-500/10 text-amber-700 dark:text-amber-400",
  low: "bg-red-600/10 text-red-700 dark:text-red-400",
};

function ConfidenceBadge({
  confidence,
}: {
  confidence: AssignmentConfidence;
}) {
  return (
    <span
      className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-medium capitalize ${
        CONFIDENCE_STYLES[confidence] ?? "bg-black/5 dark:bg-white/10"
      }`}
    >
      {confidence}
    </span>
  );
}

const SCHEDULE_STATUS_STYLES: Record<ScheduleStatus, string> = {
  draft: "bg-black/5 text-black/60 dark:bg-white/10 dark:text-white/60",
  pending_approval: "bg-amber-500/10 text-amber-700 dark:text-amber-400",
  approved: "bg-blue-600/10 text-blue-700 dark:text-blue-400",
  published: "bg-green-600/10 text-green-700 dark:text-green-400",
};

const SCHEDULE_STATUS_LABELS: Record<ScheduleStatus, string> = {
  draft: "Draft",
  pending_approval: "Pending approval",
  approved: "Approved",
  published: "Published",
};

function ScheduleStatusBadge({ status }: { status: ScheduleStatus }) {
  return (
    <span
      className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${SCHEDULE_STATUS_STYLES[status]}`}
    >
      {SCHEDULE_STATUS_LABELS[status]}
    </span>
  );
}

function DetailRow({ label, value }: { label: string; value: string }) {
  return (
    <>
      <dt className="text-black/50 dark:text-white/50">{label}</dt>
      <dd className="break-words">{value}</dd>
    </>
  );
}

function EmptyNote({ children }: { children: React.ReactNode }) {
  return (
    <p className="rounded-md border border-dashed border-black/15 px-3 py-3 text-sm text-black/50 dark:border-white/20 dark:text-white/50">
      {children}
    </p>
  );
}

function EmptyState({ onAdd }: { onAdd: () => void }) {
  return (
    <div className="rounded-lg border border-dashed border-black/15 px-6 py-16 text-center dark:border-white/20">
      <p className="text-sm font-medium">No schedules yet</p>
      <p className="mt-1 text-sm text-black/50 dark:text-white/50">
        Create a schedule for a week to generate assignments.
      </p>
      <div className="mt-4 flex justify-center">
        <PrimaryButton onClick={onAdd}>Create Schedule</PrimaryButton>
      </div>
    </div>
  );
}

function TableSkeleton() {
  return (
    <div className="space-y-2">
      {Array.from({ length: 5 }).map((_, i) => (
        <div
          key={i}
          className="h-12 animate-pulse rounded-md bg-black/5 dark:bg-white/10"
        />
      ))}
    </div>
  );
}
