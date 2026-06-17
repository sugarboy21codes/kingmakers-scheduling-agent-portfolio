-- Migration 016: Replace single required_role + min/max_staff with multi-role JSONB array
-- Format: [{"role": "cashier", "min": 2, "max": 3}, {"role": "manager", "min": 1, "max": 1}]

-- 1. Add the new column
ALTER TABLE shifts ADD COLUMN role_requirements JSONB;

-- 2. Backfill from existing data
UPDATE shifts
SET role_requirements = jsonb_build_array(
    jsonb_build_object(
        'role', required_role,
        'min', min_staff,
        'max', max_staff
    )
);

-- 3. Make it NOT NULL now that all rows are populated
ALTER TABLE shifts ALTER COLUMN role_requirements SET NOT NULL;

-- 4. Drop the old constraints that reference the old columns
ALTER TABLE shifts DROP CONSTRAINT shifts_staff_order;
ALTER TABLE shifts DROP CONSTRAINT shifts_min_staff_pos;

-- 5. Drop the old columns
ALTER TABLE shifts DROP COLUMN required_role;
ALTER TABLE shifts DROP COLUMN min_staff;
ALTER TABLE shifts DROP COLUMN max_staff;

-- 6. Update the shift RPCs (from migration 004) to use role_requirements.

-- create_shift: now takes p_role_requirements jsonb instead of
-- p_required_role / p_min_staff / p_max_staff. The argument list changes, so the
-- old overload must be dropped first — CREATE OR REPLACE cannot change a
-- function's signature in place; it would instead create a second overload whose
-- body still references the dropped columns.
DROP FUNCTION IF EXISTS public.create_shift(text, text, text, timestamptz, timestamptz, integer, integer);

CREATE OR REPLACE FUNCTION public.create_shift(
    p_tenant_id text,
    p_name text,
    p_role_requirements jsonb,
    p_start_datetime timestamptz,
    p_end_datetime timestamptz
)
RETURNS SETOF public.shifts
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    PERFORM public.set_tenant_context(p_tenant_id);

    RETURN QUERY
    INSERT INTO public.shifts
        (tenant_id, name, role_requirements, start_datetime, end_datetime)
    VALUES
        (p_tenant_id::uuid, p_name, p_role_requirements, p_start_datetime, p_end_datetime)
    RETURNING *;
END;
$$;

GRANT EXECUTE ON FUNCTION public.create_shift(text, text, jsonb, timestamptz, timestamptz) TO anon, authenticated;

-- list_shifts / get_shift: signatures unchanged. They RETURN SETOF public.shifts
-- and SELECT *, so they automatically reflect the new column set (role_requirements
-- present, the three old columns gone). Re-issued with CREATE OR REPLACE so the
-- change is explicit and the functions recompile against the new table shape.
--
-- IMPORTANT: keep the explicit `tenant_id = p_tenant_id::uuid` filter from
-- migration 012. These functions are SECURITY DEFINER (run as postgres, which has
-- BYPASSRLS), so the RLS policies are NEVER evaluated inside them — the explicit
-- filter is the only thing preventing a cross-tenant leak. Omitting it (as a plain
-- `SELECT *` would) re-introduces the exact bug 012 fixed.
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
