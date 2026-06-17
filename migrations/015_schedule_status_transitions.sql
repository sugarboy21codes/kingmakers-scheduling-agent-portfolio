-- Migration 015: Schedule status transitions RPC
-- Single RPC for validating and executing forward-only status transitions.
-- published_at already exists on schedules (migration 001). No new columns needed.

-- 1. Repoint the approved_by FK from employees(id) to public.users(id).
-- The approver is the authenticated user (public.users.id, resolved from the
-- JWT), not an employee. The original FK in migration 001 was defined inline,
-- so Postgres auto-named it schedules_approved_by_fkey (<table>_<column>_fkey).
ALTER TABLE schedules
DROP CONSTRAINT schedules_approved_by_fkey;

ALTER TABLE schedules
ADD CONSTRAINT schedules_approved_by_fkey
    FOREIGN KEY (approved_by) REFERENCES public.users(id) ON DELETE SET NULL;

-- 2. Status transition RPC.
CREATE OR REPLACE FUNCTION transition_schedule_status(
    p_schedule_id UUID,
    p_tenant_id UUID,
    p_from_status schedule_status,
    p_to_status schedule_status,
    p_approved_by UUID DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_current_status schedule_status;
    v_result JSONB;
BEGIN
    SELECT status INTO v_current_status
    FROM schedules
    WHERE id = p_schedule_id AND tenant_id = p_tenant_id;

    IF v_current_status IS NULL THEN
        RAISE EXCEPTION 'SCHEDULE_NOT_FOUND: No schedule with id % for this tenant', p_schedule_id;
    END IF;

    IF v_current_status != p_from_status THEN
        RAISE EXCEPTION 'STATUS_MISMATCH: Schedule is currently %, expected %', v_current_status, p_from_status;
    END IF;

    IF NOT (
        (p_from_status = 'draft' AND p_to_status = 'pending_approval') OR
        (p_from_status = 'pending_approval' AND p_to_status = 'approved') OR
        (p_from_status = 'approved' AND p_to_status = 'published')
    ) THEN
        RAISE EXCEPTION 'INVALID_TRANSITION: % to % is not allowed', p_from_status, p_to_status;
    END IF;

    IF p_to_status = 'approved' AND p_approved_by IS NULL THEN
        RAISE EXCEPTION 'MISSING_APPROVER: approved_by is required when transitioning to approved';
    END IF;

    UPDATE schedules
    SET status = p_to_status,
        approved_at = CASE WHEN p_to_status = 'approved' THEN NOW() ELSE approved_at END,
        approved_by = CASE WHEN p_to_status = 'approved' THEN p_approved_by ELSE approved_by END,
        published_at = CASE WHEN p_to_status = 'published' THEN NOW() ELSE published_at END
    WHERE id = p_schedule_id AND tenant_id = p_tenant_id;

    SELECT jsonb_build_object(
        'id', id,
        'tenant_id', tenant_id,
        'week_start_date', week_start_date,
        'status', status,
        'generated_at', generated_at,
        'approved_at', approved_at,
        'approved_by', approved_by,
        'published_at', published_at
    ) INTO v_result
    FROM schedules
    WHERE id = p_schedule_id AND tenant_id = p_tenant_id;

    RETURN v_result;
END;
$$;
