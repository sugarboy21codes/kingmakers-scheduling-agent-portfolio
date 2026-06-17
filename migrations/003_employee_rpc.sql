-- =============================================================================
-- Migration: 003_employee_rpc.sql
-- Combined tenant-context + query RPC functions for the employees table.
--
-- Why this is needed
-- ------------------
-- set_tenant_context() (002_rls_helpers.sql) sets app.current_tenant_id with
-- set_config(..., is_local = true), which is scoped to the current Postgres
-- transaction. PostgREST runs every HTTP request — including each call the
-- service layer makes via anon_client.rpc(...) or anon_client.table(...) —
-- in its own transaction. Calling set_tenant_context() and then issuing a
-- separate table query therefore sets the GUC in one transaction and reads
-- it (via the RLS policies' current_setting(...)::uuid) in a different one,
-- where it has reverted to the custom GUC's empty-string placeholder default
-- — causing `invalid input syntax for type uuid: ""` from the RLS policies.
--
-- The fix: expose one RPC per operation that sets the tenant context AND
-- performs the query inside the same function body, guaranteeing both run
-- in the same transaction. The service layer calls exactly one RPC per
-- request instead of set_tenant_context() followed by a table operation.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- create_employee
--
-- Sets the tenant context and inserts a new employee row in one transaction,
-- then returns the inserted row.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.create_employee(
    p_tenant_id text,
    p_first_name text,
    p_last_name text,
    p_email text,
    p_phone text,
    p_role text,
    p_is_active boolean,
    p_max_hours_per_week numeric
)
RETURNS SETOF public.employees
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    PERFORM public.set_tenant_context(p_tenant_id);

    RETURN QUERY
    INSERT INTO public.employees
        (tenant_id, first_name, last_name, email, phone, role, is_active, max_hours_per_week)
    VALUES
        (p_tenant_id::uuid, p_first_name, p_last_name, p_email, p_phone, p_role, p_is_active, p_max_hours_per_week)
    RETURNING *;
END;
$$;

GRANT EXECUTE ON FUNCTION public.create_employee(text, text, text, text, text, text, boolean, numeric) TO anon, authenticated;

-- ---------------------------------------------------------------------------
-- list_employees
--
-- Sets the tenant context and returns every employee row visible to that
-- tenant (RLS restricts the result set to rows where tenant_id matches).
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
    SELECT * FROM public.employees;
END;
$$;

GRANT EXECUTE ON FUNCTION public.list_employees(text) TO anon, authenticated;

-- ---------------------------------------------------------------------------
-- get_employee
--
-- Sets the tenant context and returns a single employee row by id, scoped
-- to the tenant via RLS. Returns no rows if the employee does not exist or
-- belongs to a different tenant.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.get_employee(p_tenant_id text, p_employee_id uuid)
RETURNS SETOF public.employees
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    PERFORM public.set_tenant_context(p_tenant_id);

    RETURN QUERY
    SELECT * FROM public.employees WHERE id = p_employee_id;
END;
$$;

GRANT EXECUTE ON FUNCTION public.get_employee(text, uuid) TO anon, authenticated;
