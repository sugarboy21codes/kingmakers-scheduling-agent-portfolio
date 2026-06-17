-- =============================================================================
-- Migration: 012_rpc_tenant_filters.sql
-- Defense-in-depth: explicit tenant_id filters in every read/update RPC.
--
-- Background
-- ----------
-- All combined RPC functions (003, 004, 005, 006, 010, 011) are
-- SECURITY DEFINER and execute with the privileges of their owner role
-- (postgres in Supabase). The postgres role has BYPASSRLS, so RLS
-- policies — including the tenant_id = current_setting('app.current_tenant_id')
-- checks — are never evaluated inside these functions. set_tenant_context()
-- still runs and sets the GUC correctly, but it has no effect on these
-- queries because RLS is skipped entirely for this role.
--
-- Verified live: list_employees(p_tenant_id) called with tenant B's id
-- returned tenant A's employee rows, and get_employee / update_employee for
-- an employee belonging to tenant A succeeded when called with tenant B's
-- p_tenant_id (returned 200 instead of empty/404).
--
-- Fix
-- ---
-- Add an explicit `tenant_id = p_tenant_id::uuid` predicate to every SELECT
-- and UPDATE in these RPCs, so tenant scoping no longer depends on RLS being
-- enforced inside SECURITY DEFINER functions. RLS remains enabled as a
-- second layer for any future direct table access (e.g. PostgREST table
-- endpoints, or functions owned by a non-BYPASSRLS role).
--
-- INSERT-returning functions (create_employee, create_shift,
-- create_schedule, create_time_off_request, create_availability) are not
-- changed here: each inserts tenant_id = p_tenant_id::uuid explicitly, so
-- the returned row is always correctly scoped regardless of RLS.
--
-- All signatures below are unchanged from 003/004/005/006/008/010/011 —
-- only function bodies are replaced via CREATE OR REPLACE FUNCTION.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- employees (003, 011)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.list_employees(p_tenant_id text)
RETURNS SETOF public.employees
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    PERFORM public.set_tenant_context(p_tenant_id);

    RETURN QUERY
    SELECT * FROM public.employees WHERE tenant_id = p_tenant_id::uuid;
END;
$$;

GRANT EXECUTE ON FUNCTION public.list_employees(text) TO anon, authenticated;

CREATE OR REPLACE FUNCTION public.get_employee(p_tenant_id text, p_employee_id uuid)
RETURNS SETOF public.employees
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    PERFORM public.set_tenant_context(p_tenant_id);

    RETURN QUERY
    SELECT * FROM public.employees
    WHERE id = p_employee_id AND tenant_id = p_tenant_id::uuid;
END;
$$;

GRANT EXECUTE ON FUNCTION public.get_employee(text, uuid) TO anon, authenticated;

CREATE OR REPLACE FUNCTION public.update_employee(
    p_tenant_id          text,
    p_employee_id        uuid,
    p_first_name         text,
    p_last_name          text,
    p_email              text,
    p_phone              text,
    p_role               text,
    p_is_active          boolean,
    p_max_hours_per_week numeric,
    p_max_days_per_week  integer
)
RETURNS SETOF public.employees
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    PERFORM public.set_tenant_context(p_tenant_id);

    RETURN QUERY
    UPDATE public.employees SET
        first_name         = COALESCE(p_first_name,         first_name),
        last_name          = COALESCE(p_last_name,          last_name),
        email              = COALESCE(p_email,              email),
        phone              = COALESCE(p_phone,              phone),
        role               = COALESCE(p_role,               role),
        is_active          = COALESCE(p_is_active,          is_active),
        max_hours_per_week = COALESCE(p_max_hours_per_week, max_hours_per_week),
        max_days_per_week  = COALESCE(p_max_days_per_week,  max_days_per_week)
    WHERE id = p_employee_id AND tenant_id = p_tenant_id::uuid
    RETURNING *;
END;
$$;

GRANT EXECUTE ON FUNCTION public.update_employee(text, uuid, text, text, text, text, text, boolean, numeric, integer) TO anon, authenticated;

-- ---------------------------------------------------------------------------
-- shifts (004)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.list_shifts(p_tenant_id text)
RETURNS SETOF public.shifts
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    PERFORM public.set_tenant_context(p_tenant_id);

    RETURN QUERY
    SELECT * FROM public.shifts WHERE tenant_id = p_tenant_id::uuid;
END;
$$;

GRANT EXECUTE ON FUNCTION public.list_shifts(text) TO anon, authenticated;

CREATE OR REPLACE FUNCTION public.get_shift(p_tenant_id text, p_shift_id uuid)
RETURNS SETOF public.shifts
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    PERFORM public.set_tenant_context(p_tenant_id);

    RETURN QUERY
    SELECT * FROM public.shifts
    WHERE id = p_shift_id AND tenant_id = p_tenant_id::uuid;
END;
$$;

GRANT EXECUTE ON FUNCTION public.get_shift(text, uuid) TO anon, authenticated;

-- ---------------------------------------------------------------------------
-- schedules (005)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.list_schedules(p_tenant_id text)
RETURNS SETOF public.schedules
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    PERFORM public.set_tenant_context(p_tenant_id);

    RETURN QUERY
    SELECT * FROM public.schedules WHERE tenant_id = p_tenant_id::uuid;
END;
$$;

GRANT EXECUTE ON FUNCTION public.list_schedules(text) TO anon, authenticated;

CREATE OR REPLACE FUNCTION public.get_schedule(p_tenant_id text, p_schedule_id uuid)
RETURNS SETOF public.schedules
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    PERFORM public.set_tenant_context(p_tenant_id);

    RETURN QUERY
    SELECT * FROM public.schedules
    WHERE id = p_schedule_id AND tenant_id = p_tenant_id::uuid;
END;
$$;

GRANT EXECUTE ON FUNCTION public.get_schedule(text, uuid) TO anon, authenticated;

-- ---------------------------------------------------------------------------
-- time_off_requests (006)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.list_time_off_requests(p_tenant_id text)
RETURNS SETOF public.time_off_requests
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    PERFORM public.set_tenant_context(p_tenant_id);

    RETURN QUERY
    SELECT * FROM public.time_off_requests WHERE tenant_id = p_tenant_id::uuid;
END;
$$;

GRANT EXECUTE ON FUNCTION public.list_time_off_requests(text) TO anon, authenticated;

CREATE OR REPLACE FUNCTION public.get_time_off_request(p_tenant_id text, p_request_id uuid)
RETURNS SETOF public.time_off_requests
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    PERFORM public.set_tenant_context(p_tenant_id);

    RETURN QUERY
    SELECT * FROM public.time_off_requests
    WHERE id = p_request_id AND tenant_id = p_tenant_id::uuid;
END;
$$;

GRANT EXECUTE ON FUNCTION public.get_time_off_request(text, uuid) TO anon, authenticated;

-- ---------------------------------------------------------------------------
-- availability (010)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.list_availability(p_tenant_id text, p_employee_id uuid)
RETURNS SETOF public.availability
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    PERFORM public.set_tenant_context(p_tenant_id);

    RETURN QUERY
    SELECT * FROM public.availability
    WHERE employee_id = p_employee_id AND tenant_id = p_tenant_id::uuid;
END;
$$;

GRANT EXECUTE ON FUNCTION public.list_availability(text, uuid) TO anon, authenticated;

CREATE OR REPLACE FUNCTION public.get_availability(p_tenant_id text, p_availability_id uuid)
RETURNS SETOF public.availability
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    PERFORM public.set_tenant_context(p_tenant_id);

    RETURN QUERY
    SELECT * FROM public.availability
    WHERE id = p_availability_id AND tenant_id = p_tenant_id::uuid;
END;
$$;

GRANT EXECUTE ON FUNCTION public.get_availability(text, uuid) TO anon, authenticated;
