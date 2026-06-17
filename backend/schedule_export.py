"""Build an employee-centric .xlsx grid for a generated schedule.

The workbook is a weekly grid: one column per day (starting from the schedule's
week_start_date), one row per employee grouped by role, with each cell showing
the shift time range (or "DO" for a day off) and color-coded by time of day.
A legend maps each shift to its color.

This module is a pure transformation: it takes already-fetched plain dicts and
returns an in-memory buffer. All DB access stays in the router.
"""

import io
from collections import defaultdict
from datetime import date, datetime, time, timedelta
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from openpyxl import Workbook
from openpyxl.styles import Alignment, Font, PatternFill

_UTC = ZoneInfo("UTC")

# Fonts
_BASE = Font(name="Arial", size=10)
_BASE_BOLD = Font(name="Arial", size=10, bold=True)
_HEADER = Font(name="Arial", size=11, bold=True)

# Alignments
_CENTER = Alignment(horizontal="center", vertical="center")
_LEFT = Alignment(horizontal="left", vertical="center")

# Category fills (time-of-day buckets)
_GREEN = PatternFill(start_color="92D050", end_color="92D050", fill_type="solid")
_RED = PatternFill(start_color="FF6B6B", end_color="FF6B6B", fill_type="solid")
_AMBER = PatternFill(start_color="FFD966", end_color="FFD966", fill_type="solid")

# Structural fills
_DO_FILL = PatternFill(start_color="D9D9D9", end_color="D9D9D9", fill_type="solid")
_SECTION_FILL = PatternFill(
    start_color="F2F2F2", end_color="F2F2F2", fill_type="solid"
)

# Day columns B..H (2..8). Column I (9) is left as a spacer; the shift legend
# starts at column J (10).
_DAY_COL_START = 2
_LEGEND_COL = 10  # J


def _parse_dt(s: str) -> datetime:
    """Parse a timestamptz string (tolerating a trailing Z)."""
    return datetime.fromisoformat(s.replace("Z", "+00:00"))


def _resolve_tz(tenant_timezone: str | None) -> ZoneInfo:
    """Resolve a tenant IANA timezone string to a ZoneInfo, falling back to UTC.

    Mirrors agent/scheduler.py: the tenants.timezone column is free-form text, so
    an unknown/blank value must not crash the export — it degrades to UTC.
    """
    if not tenant_timezone:
        return _UTC
    try:
        return ZoneInfo(tenant_timezone)
    except ZoneInfoNotFoundError:
        return _UTC


def _to_local(dt: datetime, tz: ZoneInfo) -> datetime:
    """Convert a (UTC) shift datetime into the tenant's local timezone."""
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=_UTC)
    return dt.astimezone(tz)


def _categorize(start_dt: datetime) -> tuple[str, PatternFill]:
    """Bucket a shift by its start time: Morning / Afternoon / Night.

    Expects a *local* datetime (already converted to the tenant timezone) so the
    bucket reflects the wall-clock start time managers see, not UTC.
    """
    t = start_dt.time()
    if t < time(12, 0):
        return "M", _GREEN
    if t < time(18, 0):
        return "A", _RED
    return "N", _AMBER


def _fmt_time(dt: datetime) -> str:
    """12h time, dropping minutes when on the hour: 8am, 2pm, 8:30am."""
    hour, minute = dt.hour, dt.minute
    suffix = "am" if hour < 12 else "pm"
    h12 = hour % 12 or 12
    return f"{h12}{suffix}" if minute == 0 else f"{h12}:{minute:02d}{suffix}"


def _fmt_range(shift: dict, tz: ZoneInfo) -> str:
    start = _to_local(_parse_dt(shift["start_datetime"]), tz)
    end = _to_local(_parse_dt(shift["end_datetime"]), tz)
    return f"{_fmt_time(start)}-{_fmt_time(end)}"


def build_schedule_xlsx(
    week_start_date: date,
    employees: list[dict],
    shifts: list[dict],
    assignments: list[dict],
    tenant_timezone: str,
) -> io.BytesIO:
    """Build the schedule workbook and return a BytesIO positioned at 0.

    Shift datetimes are stored as UTC; all day/time-of-day derivations below are
    done in the tenant's local timezone so the grid matches the wall-clock times
    managers see.
    """
    tz = _resolve_tz(tenant_timezone)
    shift_by_id = {s["id"]: s for s in shifts}

    def _day_index(shift: dict) -> int:
        shift_date = _to_local(_parse_dt(shift["start_datetime"]), tz).date()
        return (shift_date - week_start_date).days

    # (employee_id, day_index) -> shifts assigned that day.
    emp_day_shifts: dict[tuple[str, int], list[dict]] = defaultdict(list)
    for a in assignments:
        shift = shift_by_id.get(a["shift_id"])
        if shift is None:
            continue
        idx = _day_index(shift)
        if not 0 <= idx <= 6:
            continue
        emp_day_shifts[(a["employee_id"], idx)].append(shift)

    wb = Workbook()
    ws = wb.active
    ws.title = f"Week of {week_start_date.isoformat()}"

    # --- Header row -------------------------------------------------------
    for i in range(7):
        day = week_start_date + timedelta(days=i)
        cell = ws.cell(row=1, column=_DAY_COL_START + i, value=day.strftime("%A"))
        cell.font = _HEADER
        cell.alignment = _CENTER

    # --- Employee rows, grouped by role ----------------------------------
    employees_sorted = sorted(
        employees,
        key=lambda e: (
            (e.get("role") or "").lower(),
            (e.get("last_name") or "").lower(),
            (e.get("first_name") or "").lower(),
        ),
    )

    row = 2
    current_role: str | None = None
    for emp in employees_sorted:
        role = emp.get("role") or "Unassigned"
        if role != current_role:
            current_role = role
            # Section header spanning A-H, light gray, bold.
            for col in range(1, 9):
                c = ws.cell(row=row, column=col)
                c.fill = _SECTION_FILL
            header = ws.cell(row=row, column=1, value=role.upper())
            header.font = _HEADER
            header.alignment = _LEFT
            ws.merge_cells(
                start_row=row, start_column=1, end_row=row, end_column=8
            )
            row += 1

        name = f"{emp.get('first_name', '')} {emp.get('last_name', '')}".strip()
        name_cell = ws.cell(row=row, column=1, value=name)
        name_cell.font = _BASE_BOLD
        name_cell.alignment = _LEFT

        for i in range(7):
            cell = ws.cell(row=row, column=_DAY_COL_START + i)
            cell.font = _BASE
            cell.alignment = _CENTER
            todays = emp_day_shifts.get((emp["id"], i), [])
            if todays:
                cell.value = ", ".join(_fmt_range(shift, tz) for shift in todays)
                _, fill = _categorize(
                    _to_local(_parse_dt(todays[0]["start_datetime"]), tz)
                )
                cell.fill = fill
            else:
                cell.value = "DO"
                cell.fill = _DO_FILL

        row += 1

    # --- Shift legend (column J, from row 3) ------------------------------
    legend_title = ws.cell(row=2, column=_LEGEND_COL, value="Shift Legend")
    legend_title.font = _HEADER
    legend_title.alignment = _LEFT

    assigned_shift_ids = {a["shift_id"] for a in assignments}
    legend_shifts = [
        shift_by_id[sid] for sid in assigned_shift_ids if sid in shift_by_id
    ]
    legend_shifts.sort(
        key=lambda s: _to_local(_parse_dt(s["start_datetime"]), tz).time()
    )
    for offset, shift in enumerate(legend_shifts):
        legend_row = 3 + offset
        _, fill = _categorize(_to_local(_parse_dt(shift["start_datetime"]), tz))
        name_cell = ws.cell(row=legend_row, column=_LEGEND_COL, value=shift["name"])
        name_cell.font = _BASE
        name_cell.alignment = _LEFT
        name_cell.fill = fill
        time_cell = ws.cell(
            row=legend_row, column=_LEGEND_COL + 1, value=_fmt_range(shift, tz)
        )
        time_cell.font = _BASE
        time_cell.alignment = _LEFT

    # --- Column widths ----------------------------------------------------
    ws.column_dimensions["A"].width = 20
    for col in "BCDEFGH":
        ws.column_dimensions[col].width = 14
    ws.column_dimensions["J"].width = 22
    ws.column_dimensions["K"].width = 14

    buffer = io.BytesIO()
    wb.save(buffer)
    buffer.seek(0)
    return buffer
