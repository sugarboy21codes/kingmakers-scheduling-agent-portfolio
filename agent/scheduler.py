import json
import re
from datetime import date, datetime, time, timedelta
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

import anthropic

from api.database import admin_client

_DAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]
_UTC = ZoneInfo("UTC")

# An employee is an eligible candidate for a shift only if their availability
# window covers at least this fraction of the shift. Below full coverage (1.0)
# the gap is surfaced to Claude so it can lower confidence and note it. Kept as a
# module constant so it is easy to adjust or make tenant-configurable later.
MINIMUM_OVERLAP_PCT = 0.75

# Arbitrary reference date used only to turn naive wall-clock `time` values into
# `datetime`s so overlap durations can be computed.
_REF_DATE = date(2000, 1, 1)

DEFAULT_PRIORITIES = [
    "minimize_understaffing",
    "minimize_overstaffing",
    "balance_hours",
    "prefer_availability",
]


def _parse_dt(s: str) -> datetime:
    return datetime.fromisoformat(s.replace("Z", "+00:00"))


def _resolve_tz(tenant_timezone: str | None) -> ZoneInfo:
    """Resolve a tenant IANA timezone string to a ZoneInfo, falling back to UTC.

    The tenants.timezone column is free-form text, so an unknown/blank value
    (e.g. a typo'd IANA name) must not crash scheduling — it degrades to UTC.
    """
    if not tenant_timezone:
        return _UTC
    try:
        return ZoneInfo(tenant_timezone)
    except ZoneInfoNotFoundError:
        return _UTC


def _to_local(dt: datetime, tz: ZoneInfo) -> datetime:
    """Convert a (UTC) shift datetime into the tenant's local timezone.

    Shift datetimes are stored as timestamptz and parsed as UTC-aware; deriving
    weekday or wall-clock time from them directly would use UTC, mismatching the
    naive local values managers enter for availability. Converting first makes
    the weekday and time-of-day match the tenant's calendar.
    """
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=_UTC)
    return dt.astimezone(tz)


def _resolve_priorities(raw: Any) -> tuple[list[str], bool, str | None]:
    if raw is None:
        return DEFAULT_PRIORITIES[:], True, "not_configured"
    if not isinstance(raw, list) or not all(isinstance(p, str) for p in raw):
        return DEFAULT_PRIORITIES[:], True, "invalid_configuration"
    return list(raw), False, None


def _has_time_off(
    employee_id: str,
    shift_start: datetime,
    shift_end: datetime,
    time_off_by_employee: dict[str, list[dict]],
    tz: ZoneInfo,
) -> bool:
    # Time-off requests are stored as local calendar dates, so derive the shift's
    # date in the tenant's timezone (a UTC date can be off by one day).
    shift_start_date = _to_local(shift_start, tz).date()
    shift_end_date = _to_local(shift_end, tz).date()
    for req in time_off_by_employee.get(employee_id, []):
        tor_start = date.fromisoformat(req["start_date"])
        tor_end = date.fromisoformat(req["end_date"])
        if tor_start <= shift_end_date and tor_end >= shift_start_date:
            return True
    return False


def _fmt_t(t: time) -> str:
    """12h wall-clock label: 9am, 6pm, 9:30am."""
    suffix = "am" if t.hour < 12 else "pm"
    h12 = t.hour % 12 or 12
    return f"{h12}{suffix}" if t.minute == 0 else f"{h12}:{t.minute:02d}{suffix}"


def _describe_gap(
    avail_start: time, avail_end: time, shift_start: time, shift_end: time
) -> str | None:
    """Describe the portion of the shift the availability window does not cover.

    Returns None when the window fully covers the shift (no gap).
    """
    gaps: list[str] = []
    if avail_start > shift_start:
        gaps.append(f"{_fmt_t(shift_start)}-{_fmt_t(avail_start)} at start")
    if avail_end < shift_end:
        gaps.append(f"{_fmt_t(avail_end)}-{_fmt_t(shift_end)} at end")
    if not gaps:
        return None
    return (
        f"Available {_fmt_t(avail_start)}-{_fmt_t(avail_end)}, "
        f"shift {_fmt_t(shift_start)}-{_fmt_t(shift_end)}; "
        f"uncovered {', '.join(gaps)}"
    )


def _check_availability(
    employee_id: str,
    shift_start: datetime,
    shift_end: datetime,
    avail_by_employee: dict[str, list[dict]],
    tz: ZoneInfo,
) -> tuple[bool, float, str | None]:
    """Evaluate how well an employee's availability covers a shift.

    Availability rows are naive local wall-clock values keyed by local weekday,
    so the shift is converted into the tenant's timezone first. For each
    availability entry on the shift's day we compute the fraction of the shift
    its window covers; the best (largest) coverage wins.

    Returns (eligible, overlap_pct, gap_description) where eligible is True when
    the best coverage reaches MINIMUM_OVERLAP_PCT. gap_description is the
    uncovered portion of the best entry (None at full coverage).
    """
    local_start = _to_local(shift_start, tz)
    local_end = _to_local(shift_end, tz)
    shift_day = _DAYS[local_start.weekday()]
    shift_start_time = local_start.time().replace(tzinfo=None)
    shift_end_time = local_end.time().replace(tzinfo=None)

    shift_start_dt = datetime.combine(_REF_DATE, shift_start_time)
    shift_end_dt = datetime.combine(_REF_DATE, shift_end_time)
    shift_minutes = (shift_end_dt - shift_start_dt).total_seconds() / 60

    best_pct = 0.0
    best_gap: str | None = None
    for avail in avail_by_employee.get(employee_id, []):
        if avail["day_of_week"] != shift_day:
            continue
        avail_start = datetime.strptime(avail["start_time"][:8], "%H:%M:%S").time()
        avail_end = datetime.strptime(avail["end_time"][:8], "%H:%M:%S").time()

        overlap_start = max(datetime.combine(_REF_DATE, avail_start), shift_start_dt)
        overlap_end = min(datetime.combine(_REF_DATE, avail_end), shift_end_dt)
        overlap_minutes = max(0.0, (overlap_end - overlap_start).total_seconds() / 60)
        overlap_pct = overlap_minutes / shift_minutes if shift_minutes > 0 else 0.0

        if overlap_pct > best_pct:
            best_pct = overlap_pct
            best_gap = _describe_gap(
                avail_start, avail_end, shift_start_time, shift_end_time
            )

    eligible = best_pct >= MINIMUM_OVERLAP_PCT
    return eligible, best_pct, best_gap


def _call_claude(
    shifts: list[dict],
    employees: list[dict],
    valid_pairs: list[dict],
    priorities: list[str],
    week_start_date: date,
) -> str:
    # Normalize role names to lowercase so role matching is consistent in
    # Claude's reasoning (matching is case-insensitive everywhere else too).
    shifts_summary = [
        {
            "id": s["id"],
            "name": s["name"],
            "role_requirements": [
                {**req, "role": req["role"].lower()}
                for req in s.get("role_requirements") or []
            ],
            "start_datetime": s["start_datetime"],
            "end_datetime": s["end_datetime"],
        }
        for s in shifts
    ]
    employees_summary = [
        {
            "id": e["id"],
            "role": (e["role"] or "").lower(),
            "first_name": e["first_name"],
            "last_name": e["last_name"],
            "max_hours_per_week": e.get("max_hours_per_week"),
            "max_days_per_week": e.get("max_days_per_week"),
        }
        for e in employees
    ]
    valid_pairs_list = [
        {
            "shift_id": p["shift_id"],
            "employee_id": p["employee_id"],
            "overlap_pct": p["overlap_pct"],
            "availability_gap": p["availability_gap"],
        }
        for p in valid_pairs
    ]

    prompt = f"""You are a scheduling assistant. Generate an optimal schedule for the week starting {week_start_date.isoformat()}.

OPTIMIZATION PRIORITIES (apply in order):
{json.dumps(priorities, indent=2)}

SHIFTS:
{json.dumps(shifts_summary, indent=2)}

ACTIVE EMPLOYEES:
{json.dumps(employees_summary, indent=2)}

VALID EMPLOYEE-SHIFT PAIRS (pre-filtered for time-off, availability >= 75% overlap, and role match).
Each pair includes overlap_pct (the fraction of the shift the employee's availability covers; 1.0 = full coverage) and availability_gap (a human-readable description of the uncovered portion, or null when fully covered):
{json.dumps(valid_pairs_list, indent=2)}

INSTRUCTIONS:
- Only assign employees from the valid pairs list above; never invent pairings.
- Each shift has role_requirements: a list of {{"role", "min", "max"}}. For each role, assign only employees whose role matches, and assign between that role's min and max (inclusive).
- Prefer filling every role in every shift to at least its min before optimizing secondary goals.
- Apply the optimization priorities in the listed order to break ties.
- Assign confidence: "high" (best fit), "medium" (acceptable), "low" (only option or suboptimal). Factor overlap_pct into confidence: full coverage (1.0) supports higher confidence, and lower overlap should reduce it.
- When a pair has overlap_pct < 1.0, mention the gap in that assignment's notes (e.g. "Employee available for 89% of shift, gap 9am-10am").
- List any shift/role that cannot reach its min in unmet_shifts with a reason and suggested_action.
- Add a warning for any employee assigned near their hours/days limit, any role with only one eligible candidate, or any assignment with partial coverage (overlap_pct < 1.0).

Respond with ONLY a valid JSON object — no markdown fences, no explanation:
{{
  "assignments": [{{"shift_id": "uuid", "employee_id": "uuid", "confidence": "high|medium|low", "notes": "string"}}],
  "unmet_shifts": [{{"shift_id": "uuid", "reason": "string", "suggested_action": "string"}}],
  "warnings": [{{"type": "string", "employee_id": "uuid", "message": "string"}}],
  "summary": {{
    "total_shifts": 0,
    "filled": 0,
    "unfilled": 0,
    "optimization_priorities_used": [],
    "used_default_priorities": false,
    "default_reason": null
  }}
}}"""

    client = anthropic.Anthropic()
    message = client.messages.create(
        model="claude-sonnet-4-5",
        max_tokens=4096,
        messages=[{"role": "user", "content": prompt}],
    )
    return message.content[0].text


def generate_schedule(
    tenant_id: str, week_start_date: date, schedule_id: str
) -> dict[str, Any]:
    week_end_date = week_start_date + timedelta(days=7)

    # Fetch tenant for optimization_priorities + timezone
    tenant_result = (
        admin_client.table("tenants")
        .select("id, optimization_priorities, timezone")
        .eq("id", tenant_id)
        .single()
        .execute()
    )
    if not tenant_result.data:
        raise ValueError(f"Tenant {tenant_id} not found")

    priorities, used_default, default_reason = _resolve_priorities(
        tenant_result.data.get("optimization_priorities")
    )

    # All shift weekday/time-of-day/date derivations below happen in the tenant's
    # local timezone so they match the naive local values entered for availability
    # and time-off (shift datetimes themselves are stored/parsed as UTC).
    tz = _resolve_tz(tenant_result.data.get("timezone"))

    # Fetch shifts for the week
    shifts_result = (
        admin_client.table("shifts")
        .select("*")
        .eq("tenant_id", tenant_id)
        .gte("start_datetime", week_start_date.isoformat())
        .lt("start_datetime", week_end_date.isoformat())
        .execute()
    )
    shifts: list[dict] = shifts_result.data or []

    # Fetch active employees
    employees_result = (
        admin_client.table("employees")
        .select("*")
        .eq("tenant_id", tenant_id)
        .eq("is_active", True)
        .execute()
    )
    employees: list[dict] = employees_result.data or []

    # Fetch availability indexed by employee_id
    avail_result = (
        admin_client.table("availability")
        .select("*")
        .eq("tenant_id", tenant_id)
        .execute()
    )
    avail_by_employee: dict[str, list[dict]] = {}
    for avail in avail_result.data or []:
        avail_by_employee.setdefault(avail["employee_id"], []).append(avail)

    # Fetch approved time-off overlapping the week
    tor_result = (
        admin_client.table("time_off_requests")
        .select("employee_id, start_date, end_date")
        .eq("tenant_id", tenant_id)
        .eq("status", "approved")
        .lte("start_date", (week_end_date - timedelta(days=1)).isoformat())
        .gte("end_date", week_start_date.isoformat())
        .execute()
    )
    time_off_by_employee: dict[str, list[dict]] = {}
    for tor in tor_result.data or []:
        time_off_by_employee.setdefault(tor["employee_id"], []).append(tor)

    # Pre-filter valid pairs: constraints 1 (time-off), 2 (availability), 3 (role).
    # Each valid pair also carries its availability overlap so Claude can weigh
    # partial coverage in confidence/notes.
    valid_pairs: list[dict] = []
    for shift in shifts:
        shift_start = _parse_dt(shift["start_datetime"])
        shift_end = _parse_dt(shift["end_datetime"])
        # A shift now needs several roles; an employee is a candidate if their
        # role matches ANY entry in role_requirements. Matching is
        # case-insensitive so "Cashier" and "cashier" are treated as the same.
        shift_roles = {
            req["role"].lower() for req in shift.get("role_requirements") or []
        }
        for emp in employees:
            emp_id = emp["id"]
            if _has_time_off(emp_id, shift_start, shift_end, time_off_by_employee, tz):
                continue
            eligible, overlap_pct, gap = _check_availability(
                emp_id, shift_start, shift_end, avail_by_employee, tz
            )
            if not eligible:
                continue
            if emp["role"].lower() not in shift_roles:
                continue
            valid_pairs.append({
                "shift_id": shift["id"],
                "employee_id": emp_id,
                "overlap_pct": round(overlap_pct, 2),
                "availability_gap": gap,
            })

    # UUID sets built from the same DB fetch — used to validate Claude's output
    valid_shift_ids: set[str] = {s["id"] for s in shifts}
    valid_employee_ids: set[str] = {e["id"] for e in employees}

    raw_text = _call_claude(
        shifts=shifts,
        employees=employees,
        valid_pairs=valid_pairs,
        priorities=priorities,
        week_start_date=week_start_date,
    )

    # Parse Claude's response, tolerating stray markdown fences
    try:
        claude_data: dict = json.loads(raw_text)
    except json.JSONDecodeError:
        match = re.search(r"\{.*\}", raw_text, re.DOTALL)
        claude_data = json.loads(match.group()) if match else {}

    raw_assignments: list[dict] = claude_data.get("assignments") or []
    unmet_shifts: list[dict] = list(claude_data.get("unmet_shifts") or [])
    warnings: list[dict] = list(claude_data.get("warnings") or [])

    # UUID validation: reject any UUID not in the sets fetched above
    uuid_validated: list[dict] = []
    for assignment in raw_assignments:
        shift_id = assignment.get("shift_id", "")
        employee_id = assignment.get("employee_id", "")
        if shift_id not in valid_shift_ids or employee_id not in valid_employee_ids:
            unmet_shifts.append({
                "shift_id": shift_id,
                "reason": "invalid_assignment_data",
                "suggested_action": "Review assignment data returned by scheduling engine",
            })
            continue
        uuid_validated.append(assignment)

    # Constraint 4: hours/days cap with dynamic accumulator
    shift_lookup = {s["id"]: s for s in shifts}
    employee_lookup = {e["id"]: e for e in employees}
    hours_acc: dict[str, float] = {}
    days_acc: dict[str, set[str]] = {}
    final_assignments: list[dict] = []

    for assignment in uuid_validated:
        shift_id = assignment["shift_id"]
        employee_id = assignment["employee_id"]
        shift = shift_lookup[shift_id]
        emp = employee_lookup[employee_id]

        shift_start = _parse_dt(shift["start_datetime"])
        shift_end = _parse_dt(shift["end_datetime"])
        # Duration is timezone-invariant; the calendar date (for days-per-week
        # counting) is derived in the tenant's local timezone.
        shift_hours = (shift_end - shift_start).total_seconds() / 3600
        shift_date = _to_local(shift_start, tz).date().isoformat()

        current_hours = hours_acc.get(employee_id, 0.0)
        current_days = days_acc.get(employee_id, set())
        max_hours = emp.get("max_hours_per_week")
        max_days = emp.get("max_days_per_week")

        if max_hours is not None and (current_hours + shift_hours) > float(max_hours):
            unmet_shifts.append({
                "shift_id": shift_id,
                "reason": f"Employee {employee_id} would exceed max_hours_per_week ({max_hours}h)",
                "suggested_action": "Assign a different employee or reduce assigned hours",
            })
            continue

        new_day_count = len(current_days) + (0 if shift_date in current_days else 1)
        if max_days is not None and new_day_count > int(max_days):
            unmet_shifts.append({
                "shift_id": shift_id,
                "reason": f"Employee {employee_id} would exceed max_days_per_week ({max_days})",
                "suggested_action": "Assign a different employee",
            })
            continue

        hours_acc[employee_id] = current_hours + shift_hours
        days_acc.setdefault(employee_id, set()).add(shift_date)
        final_assignments.append(assignment)

    # Clear any prior assignments for this schedule so regeneration is idempotent
    # (and does not collide with the unique constraint). Runs unconditionally so
    # a regeneration yielding fewer/zero assignments also clears stale rows.
    # admin_client bypasses RLS for this internal write.
    admin_client.table("schedule_assignments").delete().eq(
        "schedule_id", schedule_id
    ).execute()

    # Write validated assignments — admin_client bypasses RLS for this internal write
    if final_assignments:
        rows = [
            {
                "tenant_id": tenant_id,
                "schedule_id": schedule_id,
                "shift_id": a["shift_id"],
                "employee_id": a["employee_id"],
            }
            for a in final_assignments
        ]
        admin_client.table("schedule_assignments").insert(rows).execute()

    filled_shift_ids = {a["shift_id"] for a in final_assignments}
    total_shifts = len(shifts)
    filled = len(filled_shift_ids)

    return {
        "assignments": final_assignments,
        "unmet_shifts": unmet_shifts,
        "warnings": warnings,
        "summary": {
            "total_shifts": total_shifts,
            "filled": filled,
            "unfilled": total_shifts - filled,
            "optimization_priorities_used": priorities,
            "used_default_priorities": used_default,
            "default_reason": default_reason,
        },
    }
