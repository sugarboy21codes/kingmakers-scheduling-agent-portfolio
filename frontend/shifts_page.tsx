"use client";

import { useCallback, useEffect, useState } from "react";

import { Modal } from "@/components/ui/modal";
import {
  Field,
  FormError,
  PrimaryButton,
  SecondaryButton,
  Select,
  TextInput,
} from "@/components/ui/form";
import { DayPills, DAY_ABBR, DAY_ORDER } from "@/components/ui/day-pills";
import type { DayPillItem } from "@/components/ui/day-pills";
import { api, ApiError } from "@/lib/api";
import type {
  DayOfWeek,
  RoleRequirement,
  Shift,
  ShiftCreateInput,
  ShiftUpdateInput,
} from "@/lib/types";

/** Render an ISO datetime as a readable local string. */
function formatDateTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

/** ISO datetime -> value for <input type="datetime-local"> ("YYYY-MM-DDTHH:MM", local). */
function toDatetimeLocal(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Date -> value for <input type="date"> ("YYYY-MM-DD", local). */
function toDateInputValue(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Parse a "YYYY-MM-DD" date-input value as a local Date (no timezone shift). */
function parseDateInput(value: string): Date {
  const [y, m, d] = value.split("-").map(Number);
  return new Date(y, m - 1, d);
}

/** The next upcoming Monday on/after today (used as the default week anchor). */
function nextMonday(from: Date = new Date()): Date {
  const d = new Date(from.getFullYear(), from.getMonth(), from.getDate());
  // getDay(): Sun=0..Sat=6; days until Monday (1).
  const diff = (1 - d.getDay() + 7) % 7;
  d.setDate(d.getDate() + diff);
  return d;
}

/** Add `days` to a date, returning a new Date. */
function addDays(date: Date, days: number): Date {
  const d = new Date(date);
  d.setDate(d.getDate() + days);
  return d;
}

/** Combine a local calendar date with a "HH:MM" time into a local Date. */
function combineDateAndTime(date: Date, time: string): Date {
  const [hh, mm] = time.split(":").map(Number);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), hh, mm);
}

/** "Jun 22" for the day-pill sublabel. */
function formatShortDate(date: Date): string {
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** Naive pluralization for the readable roles summary (plural when max > 1). */
function pluralizeRole(role: string, max: number): string {
  return max > 1 ? `${role}s` : role;
}

/** "2-3 cashiers, 1 manager" */
function formatRoleRequirements(reqs: RoleRequirement[]): string {
  return reqs
    .map((r) => {
      const count = r.min === r.max ? `${r.min}` : `${r.min}-${r.max}`;
      return `${count} ${pluralizeRole(r.role, r.max)}`;
    })
    .join(", ");
}

interface RoleReqRow {
  role: string;
  min: string;
  max: string;
}

interface FormState {
  name: string;
  start_datetime: string;
  end_datetime: string;
  role_requirements: RoleReqRow[];
}

function emptyRow(): RoleReqRow {
  return { role: "", min: "1", max: "1" };
}

function formFromShift(shift: Shift): FormState {
  return {
    name: shift.name,
    start_datetime: toDatetimeLocal(shift.start_datetime),
    end_datetime: toDatetimeLocal(shift.end_datetime),
    role_requirements: shift.role_requirements.map((r) => ({
      role: r.role,
      min: String(r.min),
      max: String(r.max),
    })),
  };
}

function rowsToRequirements(rows: RoleReqRow[]): RoleRequirement[] {
  return rows.map((r) => ({
    role: r.role.trim(),
    min: Number(r.min),
    max: Number(r.max),
  }));
}

/** Returns an error message if the role rows are invalid, else null. */
function validateRoleRows(rows: RoleReqRow[]): string | null {
  if (rows.length === 0) return "Add at least one role requirement.";
  for (const r of rows) {
    if (!r.role.trim()) return "Each role requirement needs a role.";
    const min = Number(r.min);
    const max = Number(r.max);
    if (!(min > 0)) return "Min staff must be greater than 0 for each role.";
    if (max < min) {
      return "Max staff must be greater than or equal to min staff for each role.";
    }
  }
  return null;
}

export default function ShiftsPage() {
  const [shifts, setShifts] = useState<Shift[]>([]);
  const [roles, setRoles] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [creating, setCreating] = useState(false);
  const [selected, setSelected] = useState<Shift | null>(null);

  // No synchronous setState here (the first statement awaits) so this is safe to
  // call straight from the mount effect; the retry button flips `loading` itself.
  // Roles are the tenant's custom vocabulary, used for the requirement dropdowns.
  const load = useCallback(async () => {
    try {
      const [shiftData, roleData] = await Promise.all([
        api.shifts.list(),
        api.tenants.getRoles(),
      ]);
      setShifts(shiftData);
      setRoles(roleData);
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof ApiError ? err.message : "Failed to load shifts.");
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
          <h1 className="text-2xl font-semibold tracking-tight">Shifts</h1>
          <p className="mt-1 text-sm text-black/50 dark:text-white/50">
            Define the shifts the agent assigns employees to.
          </p>
        </div>
        <PrimaryButton onClick={() => setCreating(true)}>Add Shift</PrimaryButton>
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
      ) : shifts.length === 0 ? (
        <EmptyState onAdd={() => setCreating(true)} />
      ) : (
        <div className="overflow-hidden rounded-lg border border-black/10 dark:border-white/15">
          <table className="w-full text-sm">
            <thead className="border-b border-black/10 bg-black/[0.02] text-left text-xs uppercase tracking-wide text-black/50 dark:border-white/15 dark:bg-white/[0.03] dark:text-white/50">
              <tr>
                <th className="px-4 py-2.5 font-medium">Name</th>
                <th className="px-4 py-2.5 font-medium">Roles</th>
                <th className="px-4 py-2.5 font-medium">Start</th>
                <th className="px-4 py-2.5 font-medium">End</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-black/5 dark:divide-white/10">
              {shifts.map((s) => (
                <tr
                  key={s.id}
                  onClick={() => setSelected(s)}
                  className="cursor-pointer transition-colors hover:bg-black/[0.03] dark:hover:bg-white/[0.04]"
                >
                  <td className="px-4 py-3 font-medium">{s.name}</td>
                  <td className="px-4 py-3 capitalize text-black/70 dark:text-white/70">
                    {formatRoleRequirements(s.role_requirements)}
                  </td>
                  <td className="px-4 py-3 text-black/70 dark:text-white/70">
                    {formatDateTime(s.start_datetime)}
                  </td>
                  <td className="px-4 py-3 text-black/70 dark:text-white/70">
                    {formatDateTime(s.end_datetime)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {creating && (
        <CreateShiftModal
          roles={roles}
          onClose={() => setCreating(false)}
          onCreated={(created) => {
            setShifts((prev) => [...prev, ...created]);
          }}
        />
      )}

      {selected && (
        <ShiftDetailModal
          shift={selected}
          roles={roles}
          onClose={() => setSelected(null)}
          onUpdated={(updated) => {
            setShifts((prev) =>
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
// Shared role-requirements editor (used by both create and edit)
// ---------------------------------------------------------------------------

function RoleRequirementRows({
  rows,
  roles,
  setRows,
}: {
  rows: RoleReqRow[];
  roles: string[];
  setRows: (updater: (prev: RoleReqRow[]) => RoleReqRow[]) => void;
}) {
  const setRow = (i: number, key: keyof RoleReqRow, value: string) =>
    setRows((prev) =>
      prev.map((r, idx) => (idx === i ? { ...r, [key]: value } : r)),
    );
  const addRow = () => setRows((prev) => [...prev, emptyRow()]);
  const removeRow = (i: number) =>
    setRows((prev) => prev.filter((_, idx) => idx !== i));

  return (
    <div className="space-y-2">
      <span className="block text-sm font-medium">
        Role requirements<span className="ml-0.5 text-red-500">*</span>
      </span>

      {roles.length === 0 && (
        <p className="text-xs text-amber-700 dark:text-amber-400">
          No roles defined yet. Add roles in Settings first.
        </p>
      )}

      <div className="grid grid-cols-[1fr_4.5rem_4.5rem_2rem] gap-2 text-xs text-black/50 dark:text-white/50">
        <span>Role</span>
        <span>Min</span>
        <span>Max</span>
        <span />
      </div>

      {rows.map((row, i) => (
        <div
          key={i}
          className="grid grid-cols-[1fr_4.5rem_4.5rem_2rem] items-center gap-2"
        >
          <Select
            aria-label={`Role ${i + 1}`}
            required
            value={row.role}
            onChange={(e) => setRow(i, "role", e.target.value)}
          >
            <option value="" disabled>
              Select role…
            </option>
            {roles.map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
            {/* Preserve a role no longer in the tenant's list (e.g. removed later). */}
            {row.role && !roles.includes(row.role) && (
              <option value={row.role}>{row.role}</option>
            )}
          </Select>
          <TextInput
            aria-label={`Min staff for role ${i + 1}`}
            type="number"
            min={1}
            required
            value={row.min}
            onChange={(e) => setRow(i, "min", e.target.value)}
          />
          <TextInput
            aria-label={`Max staff for role ${i + 1}`}
            type="number"
            min={1}
            required
            value={row.max}
            onChange={(e) => setRow(i, "max", e.target.value)}
          />
          <button
            type="button"
            aria-label={`Remove role ${i + 1}`}
            onClick={() => removeRow(i)}
            disabled={rows.length === 1}
            className="flex h-9 items-center justify-center rounded-md border border-black/15 text-black/50 transition-colors hover:bg-black/5 hover:text-foreground disabled:opacity-30 dark:border-white/20 dark:text-white/50 dark:hover:bg-white/10"
          >
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
            >
              <path d="M5 12h14" />
            </svg>
          </button>
        </div>
      ))}

      <button
        type="button"
        onClick={addRow}
        className="text-sm font-medium text-black/70 underline underline-offset-2 hover:text-foreground dark:text-white/70"
      >
        + Add Role
      </button>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------

interface DayTimes {
  start: string;
  end: string;
}

function CreateShiftModal({
  roles,
  onClose,
  onCreated,
}: {
  roles: string[];
  onClose: () => void;
  onCreated: (created: Shift[]) => void;
}) {
  const [name, setName] = useState("");
  const [weekAnchor, setWeekAnchor] = useState(() =>
    toDateInputValue(nextMonday()),
  );
  const [days, setDays] = useState<DayOfWeek[]>([]);
  const [sameTime, setSameTime] = useState(true);
  const [globalTimes, setGlobalTimes] = useState<DayTimes>({
    start: "09:00",
    end: "17:00",
  });
  const [perDay, setPerDay] = useState<Partial<Record<DayOfWeek, DayTimes>>>({});
  const [rows, setRows] = useState<RoleReqRow[]>([emptyRow()]);

  const [submitting, setSubmitting] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);

  // Selected days in canonical Mon→Sun order (state insertion order is by click).
  const selectedDays = DAY_ORDER.filter((d) => days.includes(d));

  const toggleDay = (day: DayOfWeek) =>
    setDays((prev) =>
      prev.includes(day) ? prev.filter((d) => d !== day) : [...prev, day],
    );

  const timesFor = (day: DayOfWeek): DayTimes =>
    sameTime ? globalTimes : perDay[day] ?? globalTimes;

  const setDayTime = (day: DayOfWeek, key: keyof DayTimes, value: string) =>
    setPerDay((prev) => ({
      ...prev,
      [day]: { ...(prev[day] ?? globalTimes), [key]: value },
    }));

  const pillItems: DayPillItem[] = DAY_ORDER.map((day) => {
    const date = weekAnchor
      ? addDays(parseDateInput(weekAnchor), DAY_ORDER.indexOf(day))
      : null;
    return {
      day,
      label: DAY_ABBR[day],
      sublabel: date ? formatShortDate(date) : undefined,
    };
  });

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (selectedDays.length === 0) {
      setError("Select at least one day.");
      return;
    }
    if (!weekAnchor) {
      setError("Pick the week starting date.");
      return;
    }
    for (const day of selectedDays) {
      const t = timesFor(day);
      if (t.end <= t.start) {
        setError(`End time must be after start time for ${DAY_ABBR[day]}.`);
        return;
      }
    }
    const rowsError = validateRoleRows(rows);
    if (rowsError) {
      setError(rowsError);
      return;
    }

    setSubmitting(true);
    const requirements = rowsToRequirements(rows);
    const created: Shift[] = [];
    const errors: string[] = [];

    for (let i = 0; i < selectedDays.length; i++) {
      setProgress({ done: i, total: selectedDays.length });
      const day = selectedDays[i];
      const t = timesFor(day);
      const date = addDays(parseDateInput(weekAnchor), DAY_ORDER.indexOf(day));
      const input: ShiftCreateInput = {
        name: name.trim(),
        // datetime-local has no timezone; send as ISO so the backend stores UTC.
        start_datetime: combineDateAndTime(date, t.start).toISOString(),
        end_datetime: combineDateAndTime(date, t.end).toISOString(),
        role_requirements: requirements,
      };
      try {
        created.push(await api.shifts.create(input));
      } catch (err) {
        errors.push(
          `${DAY_ABBR[day]}: ${err instanceof ApiError ? err.message : "failed"}`,
        );
      }
    }

    setProgress(null);
    if (created.length > 0) onCreated(created);

    if (errors.length === 0) {
      onClose();
      return;
    }
    setSubmitting(false);
    setError(
      `Created ${created.length} of ${selectedDays.length} shifts. ${errors.join("; ")}`,
    );
  };

  const submitLabel = submitting
    ? progress
      ? `Creating ${progress.done + 1} of ${progress.total}…`
      : "Creating…"
    : `Create ${selectedDays.length || ""} ${selectedDays.length === 1 ? "Shift" : "Shifts"}`.trim();

  return (
    <Modal open onClose={onClose} title="Add Shifts">
      <form onSubmit={submit} className="space-y-4">
        <Field label="Name" htmlFor="name" required>
          <TextInput
            id="name"
            required
            placeholder="e.g. Friday evening"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </Field>

        <Field label="Week starting" htmlFor="week_anchor" required>
          <TextInput
            id="week_anchor"
            type="date"
            required
            value={weekAnchor}
            onChange={(e) => setWeekAnchor(e.target.value)}
          />
        </Field>

        <div className="space-y-2">
          <span className="block text-sm font-medium">
            Days<span className="ml-0.5 text-red-500">*</span>
          </span>
          <DayPills items={pillItems} selected={days} onToggle={toggleDay} />
        </div>

        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={sameTime}
            onChange={(e) => setSameTime(e.target.checked)}
            className="h-4 w-4 rounded border-black/20 dark:border-white/30"
          />
          Same time for all days
        </label>

        {sameTime ? (
          <div className="grid grid-cols-2 gap-4">
            <Field label="Start time" htmlFor="start_time" required>
              <TextInput
                id="start_time"
                type="time"
                required
                value={globalTimes.start}
                onChange={(e) =>
                  setGlobalTimes((p) => ({ ...p, start: e.target.value }))
                }
              />
            </Field>
            <Field label="End time" htmlFor="end_time" required>
              <TextInput
                id="end_time"
                type="time"
                required
                value={globalTimes.end}
                onChange={(e) =>
                  setGlobalTimes((p) => ({ ...p, end: e.target.value }))
                }
              />
            </Field>
          </div>
        ) : selectedDays.length === 0 ? (
          <p className="text-xs text-black/50 dark:text-white/50">
            Select one or more days to set their times.
          </p>
        ) : (
          <div className="space-y-2">
            {selectedDays.map((day) => {
              const t = timesFor(day);
              return (
                <div
                  key={day}
                  className="grid grid-cols-[5rem_1fr_1fr] items-center gap-2"
                >
                  <span className="text-sm font-medium capitalize">{day}</span>
                  <TextInput
                    aria-label={`Start time for ${day}`}
                    type="time"
                    required
                    value={t.start}
                    onChange={(e) => setDayTime(day, "start", e.target.value)}
                  />
                  <TextInput
                    aria-label={`End time for ${day}`}
                    type="time"
                    required
                    value={t.end}
                    onChange={(e) => setDayTime(day, "end", e.target.value)}
                  />
                </div>
              );
            })}
          </div>
        )}

        <RoleRequirementRows
          rows={rows}
          roles={roles}
          setRows={(updater) => setRows((prev) => updater(prev))}
        />

        <FormError message={error} />
        <div className="flex justify-end gap-2">
          <SecondaryButton type="button" onClick={onClose} disabled={submitting}>
            Cancel
          </SecondaryButton>
          <PrimaryButton
            type="submit"
            disabled={submitting || selectedDays.length === 0}
          >
            {submitLabel}
          </PrimaryButton>
        </div>
      </form>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Detail / edit
// ---------------------------------------------------------------------------

function ShiftDetailModal({
  shift,
  roles,
  onClose,
  onUpdated,
}: {
  shift: Shift;
  roles: string[];
  onClose: () => void;
  onUpdated: (s: Shift) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState<FormState>(() => formFromShift(shift));
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const set = <K extends keyof FormState>(key: K, value: FormState[K]) =>
    setForm((prev) => ({ ...prev, [key]: value }));

  const startEdit = () => {
    setForm(formFromShift(shift));
    setError(null);
    setEditing(true);
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (new Date(form.end_datetime) <= new Date(form.start_datetime)) {
      setError("End time must be after start time.");
      return;
    }
    const rowsError = validateRoleRows(form.role_requirements);
    if (rowsError) {
      setError(rowsError);
      return;
    }

    setSubmitting(true);
    try {
      const input: ShiftUpdateInput = {
        name: form.name.trim(),
        start_datetime: new Date(form.start_datetime).toISOString(),
        end_datetime: new Date(form.end_datetime).toISOString(),
        role_requirements: rowsToRequirements(form.role_requirements),
      };
      const updated = await api.shifts.update(shift.id, input);
      onUpdated(updated);
      setEditing(false);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Failed to update shift.");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal open onClose={onClose} title={editing ? "Edit Shift" : shift.name}>
      {editing ? (
        <form onSubmit={submit} className="space-y-4">
          <Field label="Name" htmlFor="edit_name" required>
            <TextInput
              id="edit_name"
              required
              value={form.name}
              onChange={(e) => set("name", e.target.value)}
            />
          </Field>

          <div className="grid grid-cols-2 gap-4">
            <Field label="Start" htmlFor="edit_start" required>
              <TextInput
                id="edit_start"
                type="datetime-local"
                required
                value={form.start_datetime}
                onChange={(e) => set("start_datetime", e.target.value)}
              />
            </Field>
            <Field label="End" htmlFor="edit_end" required>
              <TextInput
                id="edit_end"
                type="datetime-local"
                required
                value={form.end_datetime}
                onChange={(e) => set("end_datetime", e.target.value)}
              />
            </Field>
          </div>

          <RoleRequirementRows
            rows={form.role_requirements}
            roles={roles}
            setRows={(updater) =>
              setForm((prev) => ({
                ...prev,
                role_requirements: updater(prev.role_requirements),
              }))
            }
          />

          <FormError message={error} />
          <div className="flex justify-end gap-2">
            <SecondaryButton
              type="button"
              onClick={() => setEditing(false)}
              disabled={submitting}
            >
              Cancel
            </SecondaryButton>
            <PrimaryButton type="submit" disabled={submitting}>
              {submitting ? "Saving…" : "Save changes"}
            </PrimaryButton>
          </div>
        </form>
      ) : (
        <>
          <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-3 text-sm">
            <DetailRow label="Name" value={shift.name} />
            <DetailRow label="Start" value={formatDateTime(shift.start_datetime)} />
            <DetailRow label="End" value={formatDateTime(shift.end_datetime)} />
            <dt className="text-black/50 dark:text-white/50">Roles</dt>
            <dd>
              <ul className="space-y-0.5">
                {shift.role_requirements.map((r, i) => (
                  <li key={i} className="capitalize">
                    {r.min === r.max ? r.min : `${r.min}-${r.max}`}{" "}
                    {pluralizeRole(r.role, r.max)}
                  </li>
                ))}
              </ul>
            </dd>
          </dl>
          <div className="mt-5 flex justify-end gap-2">
            <SecondaryButton type="button" onClick={onClose}>
              Close
            </SecondaryButton>
            <PrimaryButton type="button" onClick={startEdit}>
              Edit
            </PrimaryButton>
          </div>
        </>
      )}
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Shared bits
// ---------------------------------------------------------------------------

function DetailRow({ label, value }: { label: string; value: string }) {
  return (
    <>
      <dt className="text-black/50 dark:text-white/50">{label}</dt>
      <dd className="break-words">{value}</dd>
    </>
  );
}

function EmptyState({ onAdd }: { onAdd: () => void }) {
  return (
    <div className="rounded-lg border border-dashed border-black/15 px-6 py-16 text-center dark:border-white/20">
      <p className="text-sm font-medium">No shifts yet</p>
      <p className="mt-1 text-sm text-black/50 dark:text-white/50">
        Add a shift to define when staff are needed.
      </p>
      <div className="mt-4 flex justify-center">
        <PrimaryButton onClick={onAdd}>Add Shift</PrimaryButton>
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
