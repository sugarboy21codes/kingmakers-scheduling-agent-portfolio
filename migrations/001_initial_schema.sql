-- =============================================================================
-- Migration: 001_initial_schema.sql
-- King Makers Scheduling Agent — initial database schema
--
-- RLS enforcement model:
--   Every query runs through the FastAPI backend, which sets the session variable
--   app.current_tenant_id before executing any statement. RLS policies compare
--   each row's tenant_id (or id, for the tenants table) against this value.
--
--   Backend sets it with:
--     SET LOCAL app.current_tenant_id = '<uuid>';
--
--   The service role key bypasses RLS and is used only for tenant provisioning.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- ENUMS
-- ---------------------------------------------------------------------------

CREATE TYPE autonomy_mode AS ENUM (
    'fully_autonomous',
    'propose_and_approve'
);

CREATE TYPE day_of_week AS ENUM (
    'monday',
    'tuesday',
    'wednesday',
    'thursday',
    'friday',
    'saturday',
    'sunday'
);

CREATE TYPE schedule_status AS ENUM (
    'draft',
    'pending_approval',
    'approved',
    'published'
);

CREATE TYPE assignment_status AS ENUM (
    'assigned',
    'confirmed',
    'swapped',
    'dropped'
);

CREATE TYPE request_type AS ENUM (
    'time_off',
    'swap'
);

CREATE TYPE request_status AS ENUM (
    'pending',
    'approved',
    'denied'
);

CREATE TYPE notification_channel AS ENUM (
    'email',
    'sms'
);

CREATE TYPE notification_status AS ENUM (
    'pending',
    'sent',
    'failed'
);

-- ---------------------------------------------------------------------------
-- 1. TENANTS
-- ---------------------------------------------------------------------------

CREATE TABLE tenants (
    id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    name            text        NOT NULL,
    autonomy_mode   autonomy_mode NOT NULL DEFAULT 'propose_and_approve',
    timezone        text        NOT NULL DEFAULT 'UTC',
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;

-- For tenants, the row's own id is compared against the session tenant.
CREATE POLICY tenants_select ON tenants
    FOR SELECT
    USING (id = current_setting('app.current_tenant_id', true)::uuid);

CREATE POLICY tenants_insert ON tenants
    FOR INSERT
    WITH CHECK (id = current_setting('app.current_tenant_id', true)::uuid);

CREATE POLICY tenants_update ON tenants
    FOR UPDATE
    USING (id = current_setting('app.current_tenant_id', true)::uuid);

CREATE POLICY tenants_delete ON tenants
    FOR DELETE
    USING (id = current_setting('app.current_tenant_id', true)::uuid);

-- ---------------------------------------------------------------------------
-- 2. EMPLOYEES
-- ---------------------------------------------------------------------------

CREATE TABLE employees (
    id                  uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id           uuid        NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    first_name          text        NOT NULL,
    last_name           text        NOT NULL,
    email               text        NOT NULL,
    phone               text,
    role                text        NOT NULL,
    is_active           boolean     NOT NULL DEFAULT true,
    max_hours_per_week  numeric(5, 2),
    created_at          timestamptz NOT NULL DEFAULT now(),
    updated_at          timestamptz NOT NULL DEFAULT now(),
    -- email must be unique within a tenant
    CONSTRAINT employees_tenant_email_unique UNIQUE (tenant_id, email)
);

ALTER TABLE employees ENABLE ROW LEVEL SECURITY;

CREATE POLICY employees_select ON employees
    FOR SELECT
    USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

CREATE POLICY employees_insert ON employees
    FOR INSERT
    WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

CREATE POLICY employees_update ON employees
    FOR UPDATE
    USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

CREATE POLICY employees_delete ON employees
    FOR DELETE
    USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

CREATE INDEX idx_employees_tenant_id ON employees (tenant_id);
CREATE INDEX idx_employees_tenant_role ON employees (tenant_id, role);

-- ---------------------------------------------------------------------------
-- 3. AVAILABILITY
-- ---------------------------------------------------------------------------

CREATE TABLE availability (
    id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       uuid        NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    employee_id     uuid        NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
    day_of_week     day_of_week NOT NULL,
    start_time      time        NOT NULL,
    end_time        time        NOT NULL,
    is_recurring    boolean     NOT NULL DEFAULT true,
    -- null effective_date means the recurring rule has no start bound
    effective_date  date,
    CONSTRAINT availability_time_order CHECK (end_time > start_time)
);

ALTER TABLE availability ENABLE ROW LEVEL SECURITY;

CREATE POLICY availability_select ON availability
    FOR SELECT
    USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

CREATE POLICY availability_insert ON availability
    FOR INSERT
    WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

CREATE POLICY availability_update ON availability
    FOR UPDATE
    USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

CREATE POLICY availability_delete ON availability
    FOR DELETE
    USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

CREATE INDEX idx_availability_tenant_id    ON availability (tenant_id);
CREATE INDEX idx_availability_employee_id  ON availability (employee_id);
CREATE INDEX idx_availability_tenant_day   ON availability (tenant_id, day_of_week);

-- ---------------------------------------------------------------------------
-- 4. SHIFTS
-- ---------------------------------------------------------------------------

CREATE TABLE shifts (
    id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       uuid        NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    name            text        NOT NULL,
    required_role   text        NOT NULL,
    start_datetime  timestamptz NOT NULL,
    end_datetime    timestamptz NOT NULL,
    min_staff       integer     NOT NULL DEFAULT 1,
    max_staff       integer     NOT NULL DEFAULT 1,
    created_at      timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT shifts_datetime_order CHECK (end_datetime > start_datetime),
    CONSTRAINT shifts_staff_order    CHECK (max_staff >= min_staff),
    CONSTRAINT shifts_min_staff_pos  CHECK (min_staff > 0)
);

ALTER TABLE shifts ENABLE ROW LEVEL SECURITY;

CREATE POLICY shifts_select ON shifts
    FOR SELECT
    USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

CREATE POLICY shifts_insert ON shifts
    FOR INSERT
    WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

CREATE POLICY shifts_update ON shifts
    FOR UPDATE
    USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

CREATE POLICY shifts_delete ON shifts
    FOR DELETE
    USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

CREATE INDEX idx_shifts_tenant_id          ON shifts (tenant_id);
CREATE INDEX idx_shifts_tenant_start       ON shifts (tenant_id, start_datetime);
CREATE INDEX idx_shifts_tenant_role        ON shifts (tenant_id, required_role);

-- ---------------------------------------------------------------------------
-- 5. SCHEDULES
-- ---------------------------------------------------------------------------

CREATE TABLE schedules (
    id              uuid            PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       uuid            NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    week_start_date date            NOT NULL,
    status          schedule_status NOT NULL DEFAULT 'draft',
    generated_at    timestamptz     NOT NULL DEFAULT now(),
    approved_at     timestamptz,
    -- uuid of the employee or admin who approved; null until approved
    approved_by     uuid            REFERENCES employees(id) ON DELETE SET NULL,
    published_at    timestamptz,
    CONSTRAINT schedules_approved_at_requires_approver
        CHECK (approved_at IS NULL OR approved_by IS NOT NULL)
);

ALTER TABLE schedules ENABLE ROW LEVEL SECURITY;

CREATE POLICY schedules_select ON schedules
    FOR SELECT
    USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

CREATE POLICY schedules_insert ON schedules
    FOR INSERT
    WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

CREATE POLICY schedules_update ON schedules
    FOR UPDATE
    USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

CREATE POLICY schedules_delete ON schedules
    FOR DELETE
    USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

CREATE INDEX idx_schedules_tenant_id         ON schedules (tenant_id);
CREATE INDEX idx_schedules_tenant_week       ON schedules (tenant_id, week_start_date);
CREATE INDEX idx_schedules_tenant_status     ON schedules (tenant_id, status);

-- ---------------------------------------------------------------------------
-- 6. SCHEDULE_ASSIGNMENTS
-- ---------------------------------------------------------------------------

CREATE TABLE schedule_assignments (
    id          uuid                PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id   uuid                NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    schedule_id uuid                NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
    shift_id    uuid                NOT NULL REFERENCES shifts(id) ON DELETE CASCADE,
    employee_id uuid                NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
    status      assignment_status   NOT NULL DEFAULT 'assigned',
    created_at  timestamptz         NOT NULL DEFAULT now(),
    -- an employee can only be assigned once per shift within a schedule
    CONSTRAINT schedule_assignments_unique UNIQUE (schedule_id, shift_id, employee_id)
);

ALTER TABLE schedule_assignments ENABLE ROW LEVEL SECURITY;

CREATE POLICY schedule_assignments_select ON schedule_assignments
    FOR SELECT
    USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

CREATE POLICY schedule_assignments_insert ON schedule_assignments
    FOR INSERT
    WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

CREATE POLICY schedule_assignments_update ON schedule_assignments
    FOR UPDATE
    USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

CREATE POLICY schedule_assignments_delete ON schedule_assignments
    FOR DELETE
    USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

CREATE INDEX idx_schedule_assignments_tenant_id   ON schedule_assignments (tenant_id);
CREATE INDEX idx_schedule_assignments_schedule_id ON schedule_assignments (schedule_id);
CREATE INDEX idx_schedule_assignments_shift_id    ON schedule_assignments (shift_id);
CREATE INDEX idx_schedule_assignments_employee_id ON schedule_assignments (employee_id);

-- ---------------------------------------------------------------------------
-- 7. TIME_OFF_REQUESTS
-- ---------------------------------------------------------------------------

CREATE TABLE time_off_requests (
    id              uuid            PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       uuid            NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    employee_id     uuid            NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
    request_type    request_type    NOT NULL,
    start_date      date            NOT NULL,
    end_date        date            NOT NULL,
    status          request_status  NOT NULL DEFAULT 'pending',
    reason          text,
    created_at      timestamptz     NOT NULL DEFAULT now(),
    reviewed_at     timestamptz,
    -- uuid of the employee or admin who reviewed the request
    reviewed_by     uuid            REFERENCES employees(id) ON DELETE SET NULL,
    CONSTRAINT time_off_date_order CHECK (end_date >= start_date),
    CONSTRAINT time_off_reviewed_at_requires_reviewer
        CHECK (reviewed_at IS NULL OR reviewed_by IS NOT NULL)
);

ALTER TABLE time_off_requests ENABLE ROW LEVEL SECURITY;

CREATE POLICY time_off_requests_select ON time_off_requests
    FOR SELECT
    USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

CREATE POLICY time_off_requests_insert ON time_off_requests
    FOR INSERT
    WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

CREATE POLICY time_off_requests_update ON time_off_requests
    FOR UPDATE
    USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

CREATE POLICY time_off_requests_delete ON time_off_requests
    FOR DELETE
    USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

CREATE INDEX idx_time_off_requests_tenant_id    ON time_off_requests (tenant_id);
CREATE INDEX idx_time_off_requests_employee_id  ON time_off_requests (employee_id);
CREATE INDEX idx_time_off_requests_start_date   ON time_off_requests (tenant_id, start_date);
CREATE INDEX idx_time_off_requests_status       ON time_off_requests (tenant_id, status);

-- ---------------------------------------------------------------------------
-- 8. NOTIFICATIONS
-- ---------------------------------------------------------------------------

CREATE TABLE notifications (
    id              uuid                    PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       uuid                    NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    employee_id     uuid                    NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
    channel         notification_channel    NOT NULL,
    message_type    text                    NOT NULL,
    payload         jsonb                   NOT NULL DEFAULT '{}',
    status          notification_status     NOT NULL DEFAULT 'pending',
    created_at      timestamptz             NOT NULL DEFAULT now(),
    sent_at         timestamptz
);

ALTER TABLE notifications ENABLE ROW LEVEL SECURITY;

CREATE POLICY notifications_select ON notifications
    FOR SELECT
    USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

CREATE POLICY notifications_insert ON notifications
    FOR INSERT
    WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

CREATE POLICY notifications_update ON notifications
    FOR UPDATE
    USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

CREATE POLICY notifications_delete ON notifications
    FOR DELETE
    USING (tenant_id = current_setting('app.current_tenant_id', true)::uuid);

CREATE INDEX idx_notifications_tenant_id    ON notifications (tenant_id);
CREATE INDEX idx_notifications_employee_id  ON notifications (employee_id);
CREATE INDEX idx_notifications_status       ON notifications (tenant_id, status);
CREATE INDEX idx_notifications_created_at   ON notifications (tenant_id, created_at);

-- ---------------------------------------------------------------------------
-- UPDATED_AT TRIGGER FUNCTION
-- Automatically keeps updated_at current on tenants and employees.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = now();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER tenants_set_updated_at
    BEFORE UPDATE ON tenants
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TRIGGER employees_set_updated_at
    BEFORE UPDATE ON employees
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();
