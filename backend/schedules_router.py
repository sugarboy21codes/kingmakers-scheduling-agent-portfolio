from datetime import date
from typing import Any
from uuid import UUID

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import StreamingResponse
from postgrest.exceptions import APIError

from agent.scheduler import generate_schedule
from api.database import admin_client, anon_client
from api.models.schedule import ScheduleCreate, ScheduleResponse
from api.services.schedule_export import build_schedule_xlsx

router = APIRouter(prefix="/api/v1/schedules", tags=["schedules"])

XLSX_MEDIA_TYPE = (
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
)

# transition_schedule_status (migration 015) raises plpgsql exceptions whose
# message is prefixed with a machine-readable code; map each to an HTTP status.
_TRANSITION_ERROR_STATUS = {
    "SCHEDULE_NOT_FOUND": 404,
    "STATUS_MISMATCH": 409,  # Conflict — schedule is not in the expected state
    "INVALID_TRANSITION": 400,
    "MISSING_APPROVER": 400,
}


def _transition_schedule_status(params: dict) -> dict:
    """Call the transition_schedule_status RPC, mapping its coded errors to HTTP.

    The RPC is SECURITY DEFINER and filters on tenant_id internally, so it runs
    on anon_client like the other schedule RPCs. On a raised plpgsql exception
    supabase-py surfaces a postgrest APIError whose message carries the code
    prefix (e.g. "STATUS_MISMATCH: ..."); unrecognized errors become a 500.
    """
    try:
        result = anon_client.rpc("transition_schedule_status", params).execute()
    except APIError as exc:
        message = exc.message or str(exc)
        for code, status in _TRANSITION_ERROR_STATUS.items():
            if code in message:
                raise HTTPException(status_code=status, detail=message) from exc
        raise HTTPException(
            status_code=500, detail="Failed to transition schedule status."
        ) from exc

    # The RPC returns a single JSONB object (not a row set); tolerate either shape.
    data = result.data
    if isinstance(data, list):
        data = data[0] if data else None
    if not data:
        raise HTTPException(
            status_code=500, detail="Failed to transition schedule status."
        )
    return data


@router.post("", response_model=ScheduleResponse, status_code=201)
def create_schedule(payload: ScheduleCreate, request: Request):
    """Create a new schedule (in 'draft' status) for the current tenant.

    Calls the create_schedule RPC, which sets the tenant context and runs
    the insert inside a single Postgres transaction (see api/routers/employees.py
    for why set_tenant_context() followed by a separate table call would
    cause the RLS policies to see an empty string instead of the tenant UUID).
    """
    result = (
        anon_client.rpc(
            "create_schedule",
            {
                "p_tenant_id": request.state.tenant_id,
                "p_week_start_date": payload.week_start_date.isoformat(),
            },
        )
        .execute()
    )

    if not result.data:
        raise HTTPException(status_code=500, detail="Failed to create schedule.")

    return result.data[0]


@router.get("", response_model=list[ScheduleResponse])
def list_schedules(request: Request):
    """List all schedules for the current tenant.

    Calls the list_schedules RPC so the tenant context and the select run
    in the same transaction (see create_schedule for why this matters).
    """
    result = anon_client.rpc("list_schedules", {"p_tenant_id": request.state.tenant_id}).execute()

    return result.data


@router.get("/{schedule_id}", response_model=ScheduleResponse)
def get_schedule(schedule_id: UUID, request: Request):
    """Fetch a single schedule by ID, scoped to the current tenant via RLS.

    Calls the get_schedule RPC so the tenant context and the select run in
    the same transaction (see create_schedule for why this matters).
    """
    result = (
        anon_client.rpc(
            "get_schedule",
            {"p_tenant_id": request.state.tenant_id, "p_schedule_id": str(schedule_id)},
        )
        .execute()
    )

    if not result.data:
        raise HTTPException(status_code=404, detail="Schedule not found.")

    return result.data[0]


@router.post("/{schedule_id}/generate")
def generate_schedule_endpoint(
    schedule_id: UUID, request: Request
) -> dict[str, Any]:
    """Run the AI scheduling engine for an existing schedule.

    Fetches the schedule to confirm it belongs to the current tenant and to
    obtain week_start_date, then delegates to generate_schedule which handles
    constraint evaluation, Claude API call, UUID validation, and DB writes.
    """
    schedule_result = (
        anon_client.rpc(
            "get_schedule",
            {
                "p_tenant_id": request.state.tenant_id,
                "p_schedule_id": str(schedule_id),
            },
        )
        .execute()
    )
    if not schedule_result.data:
        raise HTTPException(status_code=404, detail="Schedule not found.")

    week_start_date = date.fromisoformat(
        schedule_result.data[0]["week_start_date"]
    )
    return generate_schedule(
        tenant_id=request.state.tenant_id,
        week_start_date=week_start_date,
        schedule_id=str(schedule_id),
    )


@router.get("/{schedule_id}/export")
def export_schedule(schedule_id: UUID, request: Request):
    """Export a generated schedule as an employee-centric .xlsx grid.

    Gathers the schedule, its assignments, and the tenant's employees and
    shifts, then delegates the workbook layout to the schedule_export service.

    Tenant scoping: the schedule, employees, and shifts come through the
    tenant-scoped RPCs (RLS-enforced). schedule_assignments has no combined
    RPC, so — as in agent/scheduler.py — it is read via admin_client with an
    explicit tenant_id filter (set_tenant_context() + a separate .table()
    call would run in different transactions, leaving the GUC unset and RLS
    returning nothing). The filter on the verified request.state.tenant_id
    keeps isolation intact.
    """
    tenant_id = request.state.tenant_id

    schedule_result = anon_client.rpc(
        "get_schedule",
        {"p_tenant_id": tenant_id, "p_schedule_id": str(schedule_id)},
    ).execute()
    if not schedule_result.data:
        raise HTTPException(status_code=404, detail="Schedule not found.")

    week_start_date = date.fromisoformat(
        schedule_result.data[0]["week_start_date"]
    )

    assignments_result = (
        admin_client.table("schedule_assignments")
        .select("shift_id, employee_id")
        .eq("schedule_id", str(schedule_id))
        .eq("tenant_id", tenant_id)
        .execute()
    )
    assignments = assignments_result.data or []
    if not assignments:
        raise HTTPException(
            status_code=404, detail="Schedule has no assignments to export."
        )

    employees = (
        anon_client.rpc("list_employees", {"p_tenant_id": tenant_id})
        .execute()
        .data
        or []
    )
    shifts = (
        anon_client.rpc("list_shifts", {"p_tenant_id": tenant_id})
        .execute()
        .data
        or []
    )

    # Tenant timezone so the workbook renders shift times in local wall-clock.
    tenant_result = (
        admin_client.table("tenants")
        .select("timezone")
        .eq("id", tenant_id)
        .single()
        .execute()
    )
    tenant_timezone = (tenant_result.data or {}).get("timezone") or "UTC"

    buffer = build_schedule_xlsx(
        week_start_date=week_start_date,
        employees=employees,
        shifts=shifts,
        assignments=assignments,
        tenant_timezone=tenant_timezone,
    )

    filename = f"schedule-week-of-{week_start_date.isoformat()}.xlsx"
    return StreamingResponse(
        buffer,
        media_type=XLSX_MEDIA_TYPE,
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@router.post("/{schedule_id}/submit", response_model=ScheduleResponse)
def submit_schedule(schedule_id: UUID, request: Request):
    """Submit a draft schedule for approval (draft -> pending_approval)."""
    return _transition_schedule_status(
        {
            "p_schedule_id": str(schedule_id),
            "p_tenant_id": request.state.tenant_id,
            "p_from_status": "draft",
            "p_to_status": "pending_approval",
        }
    )


@router.post("/{schedule_id}/approve", response_model=ScheduleResponse)
def approve_schedule(schedule_id: UUID, request: Request):
    """Approve a submitted schedule (pending_approval -> approved).

    The approver identity comes from the verified JWT (request.state.user_id,
    which is public.users.id) and is recorded as approved_by by the RPC.
    """
    return _transition_schedule_status(
        {
            "p_schedule_id": str(schedule_id),
            "p_tenant_id": request.state.tenant_id,
            "p_from_status": "pending_approval",
            "p_to_status": "approved",
            "p_approved_by": request.state.user_id,
        }
    )


@router.post("/{schedule_id}/publish", response_model=ScheduleResponse)
def publish_schedule(schedule_id: UUID, request: Request):
    """Publish an approved schedule (approved -> published)."""
    result = _transition_schedule_status(
        {
            "p_schedule_id": str(schedule_id),
            "p_tenant_id": request.state.tenant_id,
            "p_from_status": "approved",
            "p_to_status": "published",
        }
    )
    # Future: trigger Resend email notifications here
    return result
