/**
 * TypeScript mirrors of the backend Pydantic models (api/models/*.py).
 *
 * Conventions:
 *  - UUIDs, dates, datetimes, and times all serialize to JSON as strings, so
 *    they are typed `string` here. A few aliases document the expected shape.
 *  - `*Input` types are request bodies. They deliberately OMIT `tenant_id`:
 *    the API client injects it from the authenticated session, and the backend
 *    derives the authoritative tenant from the JWT regardless.
 *  - Response types match the `*Response` Pydantic models field-for-field.
 */

/** ISO-8601 date, e.g. "2026-06-11". */
export type ISODate = string;
/** ISO-8601 datetime, e.g. "2026-06-11T09:00:00Z". */
export type ISODateTime = string;
/** Time of day "HH:MM" or "HH:MM:SS". */
export type ISOTime = string;
/** UUID string. */
export type UUID = string;

// ---------------------------------------------------------------------------
// Identity (GET /api/v1/me)
// ---------------------------------------------------------------------------

export interface Me {
  user_id: UUID;
  tenant_id: UUID;
  role: UserRole;
  email: string;
  full_name: string | null;
}

export type UserRole = "admin" | "manager" | "staff";

// ---------------------------------------------------------------------------
// Tenants
// ---------------------------------------------------------------------------

export type AutonomyMode = "fully_autonomous" | "propose_and_approve";

/** Scheduler optimization objectives; the stored order is significant. */
export type OptimizationPriority =
  | "minimize_understaffing"
  | "minimize_overstaffing"
  | "balance_hours"
  | "prefer_availability";

export interface Tenant {
  id: UUID;
  name: string;
  autonomy_mode: AutonomyMode;
  timezone: string;
  created_at: ISODateTime;
  optimization_priorities: OptimizationPriority[] | null;
}

// ---------------------------------------------------------------------------
// Employees
// ---------------------------------------------------------------------------

export interface Employee {
  id: UUID;
  tenant_id: UUID;
  first_name: string;
  last_name: string;
  email: string;
  phone: string | null;
  role: string;
  is_active: boolean;
  max_hours_per_week: number;
  max_days_per_week: number | null;
  created_at: ISODateTime;
}

export interface EmployeeCreateInput {
  first_name: string;
  last_name: string;
  email: string;
  phone?: string | null;
  role: string;
  is_active?: boolean;
  max_hours_per_week?: number;
  max_days_per_week?: number | null;
}

/** All fields optional — only those present are written (COALESCE on the backend). */
export interface EmployeeUpdateInput {
  first_name?: string;
  last_name?: string;
  email?: string;
  phone?: string | null;
  role?: string;
  is_active?: boolean;
  max_hours_per_week?: number;
  max_days_per_week?: number | null;
}

// ---------------------------------------------------------------------------
// Shifts
// ---------------------------------------------------------------------------

/** One role's staffing need within a shift, e.g. 2-3 cashiers. */
export interface RoleRequirement {
  role: string;
  min: number;
  max: number;
}

export interface Shift {
  id: UUID;
  tenant_id: UUID;
  name: string;
  role_requirements: RoleRequirement[];
  start_datetime: ISODateTime;
  end_datetime: ISODateTime;
  created_at: ISODateTime;
}

export interface ShiftCreateInput {
  name: string;
  role_requirements: RoleRequirement[];
  start_datetime: ISODateTime;
  end_datetime: ISODateTime;
}

/** All fields optional — only those present are written (COALESCE on the backend). */
export interface ShiftUpdateInput {
  name?: string;
  role_requirements?: RoleRequirement[];
  start_datetime?: ISODateTime;
  end_datetime?: ISODateTime;
}

// ---------------------------------------------------------------------------
// Schedules
// ---------------------------------------------------------------------------

export type ScheduleStatus =
  | "draft"
  | "pending_approval"
  | "approved"
  | "published";

export interface Schedule {
  id: UUID;
  tenant_id: UUID;
  week_start_date: ISODate;
  status: ScheduleStatus;
  generated_at: ISODateTime;
  approved_at: ISODateTime | null;
  approved_by: UUID | null;
  published_at: ISODateTime | null;
}

export interface ScheduleCreateInput {
  week_start_date: ISODate;
}

// ---------------------------------------------------------------------------
// Schedule generation result (POST /api/v1/schedules/{id}/generate)
//
// Mirrors the dict returned by agent/scheduler.py::generate_schedule. The
// engine returns only UUIDs for shifts/employees; the UI resolves them to
// names from the loaded employees + shifts lists.
// ---------------------------------------------------------------------------

export type AssignmentConfidence = "high" | "medium" | "low";

export interface ScheduleAssignment {
  shift_id: UUID;
  employee_id: UUID;
  confidence: AssignmentConfidence;
  notes: string;
}

export interface UnmetShift {
  shift_id: UUID;
  reason: string;
  suggested_action: string;
}

export interface ScheduleWarning {
  type: string;
  employee_id: UUID;
  message: string;
}

export interface ScheduleSummary {
  total_shifts: number;
  filled: number;
  unfilled: number;
  optimization_priorities_used: string[];
  used_default_priorities: boolean;
  default_reason: string | null;
}

export interface GenerateScheduleResult {
  assignments: ScheduleAssignment[];
  unmet_shifts: UnmetShift[];
  warnings: ScheduleWarning[];
  summary: ScheduleSummary;
}

// ---------------------------------------------------------------------------
// Time-off requests
// ---------------------------------------------------------------------------

export type RequestType = "time_off" | "swap";
export type RequestStatus = "pending" | "approved" | "denied";

export interface TimeOffRequest {
  id: UUID;
  tenant_id: UUID;
  employee_id: UUID;
  request_type: RequestType;
  start_date: ISODate;
  end_date: ISODate;
  status: RequestStatus;
  reason: string | null;
  created_at: ISODateTime;
  reviewed_at: ISODateTime | null;
  reviewed_by: UUID | null;
}

export interface TimeOffRequestCreateInput {
  employee_id: UUID;
  request_type: RequestType;
  start_date: ISODate;
  end_date: ISODate;
  reason?: string | null;
}

// ---------------------------------------------------------------------------
// Availability
// ---------------------------------------------------------------------------

export type DayOfWeek =
  | "monday"
  | "tuesday"
  | "wednesday"
  | "thursday"
  | "friday"
  | "saturday"
  | "sunday";

export interface Availability {
  id: UUID;
  tenant_id: UUID;
  employee_id: UUID;
  day_of_week: DayOfWeek;
  start_time: ISOTime;
  end_time: ISOTime;
  is_recurring: boolean;
  effective_date: ISODate | null;
}

export interface AvailabilityCreateInput {
  employee_id: UUID;
  day_of_week: DayOfWeek;
  start_time: ISOTime;
  end_time: ISOTime;
  is_recurring?: boolean;
  effective_date?: ISODate | null;
}

/** All fields optional — only those present are written (COALESCE on the backend). */
export interface AvailabilityUpdateInput {
  day_of_week?: DayOfWeek;
  start_time?: ISOTime;
  end_time?: ISOTime;
  is_recurring?: boolean;
}
