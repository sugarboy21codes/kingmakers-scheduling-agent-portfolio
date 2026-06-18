# King Makers Scheduling Agent

A multi-tenant, AI-assisted workforce scheduling system. Built and operated through King Makers Inc., an AI-native consulting and product company, since early 2026. FastAPI backend, Next.js frontend, Supabase/Postgres with row-level security, Claude as the reasoning engine inside a constrained decision loop. This README shows how it actually works, not just what it does.

Note on the snippets below: these reflect the actual architecture decisions made during development, reconstructed here for readability rather than pasted verbatim from the production files. The real implementation sits in `agent/`, `backend/`, `frontend/`, and `migrations/` in this repo.

## What happens when a manager runs the scheduler

A manager opens the dashboard for a tenant, picks the week, and hits run. That calls `generate_schedule(tenant_id, week_start_date)`, which uses Claude as the reasoning step inside a four-stage process.

**Step 1: Build the eligible pool, per shift, before Claude sees anything.**

```python
def eligible_pool(shift, employees, running_totals):
    pool = []
    for employee in employees:
        if has_approved_time_off(employee, shift):
            continue
        if not meets_availability(employee, shift, overlap_threshold=0.75):
            continue
        if not has_required_role(employee, shift.role_requirements, case_insensitive=True):
            continue
        if exceeds_cap(employee, shift, running_totals):
            continue
        pool.append(employee)
    return pool
```

The order is deliberate, not arbitrary. Time off and availability and role match are static lookups, cheap to check and either obviously true or obviously false. The cap check runs last because it is dynamic: it depends on what else has already been assigned in this same scheduling run, so it has to accumulate as the loop progresses rather than being knowable in advance. Checking the cheap disqualifying conditions first means the expensive running-total check only runs for employees who already cleared everything else. The cap itself isn't one-size-fits-all either: it checks `max_hours_per_week` for hourly industries and `max_days_per_week` for industries that schedule by shift count rather than hours, healthcare being the clearest example, so a single tenant model doesn't force every industry into the same constraint shape.

If a shift needs a Barista and a General Service worker simultaneously (`role_requirements` is JSONB, so a shift can require more than one role at once), an employee only enters the pool for the role they actually qualify for. None of this touches Claude. It is plain deterministic code, because eligibility is a fact, not a judgment call.

**Step 2: Claude reasons over the filtered pool using that tenant's priorities, not a global default.**

Every tenant has its own ranked list of optimisation priorities, stored as JSONB:

```json
{
  "optimization_priorities": [
    "minimize_understaffing",
    "minimize_overstaffing",
    "balance_hours",
    "prefer_availability"
  ]
}
```

Tenant A ranking understaffing risk first and Tenant B ranking employee availability preference first will get genuinely different assignments from the same eligible pool, even with identical employees and shifts, because Claude uses the order as the tie-breaking hierarchy when the hard constraints alone do not produce a single best answer. If a tenant has not set this list, the engine falls back to the default order above and the response carries `used_default_priorities: true` with `default_reason: "not_configured"`. If the array is present but malformed, a missing value or a typo, the same fallback applies but the reason is flagged as `"invalid_configuration"` instead. Those two states get conflated easily and shouldn't be: one means a tenant hasn't gotten to setup yet, the other means something is actually broken and needs attention.

**Step 3: Claude returns a structured object, not prose.**

```json
{
  "assignments": [
    {"shift_id": "shift_104", "employee_id": "emp_22", "role": "Barista"}
  ],
  "unmet_shifts": [
    {"shift_id": "shift_109", "reason": "No eligible employee cleared all hard constraints for this role and time window"}
  ],
  "warnings": [
    {"type": "uuid_validation_failed", "shift_id": "shift_112", "detail": "Proposed employee_id did not match an active record in this tenant; assignment withheld"}
  ],
  "summary": "11 of 12 shifts filled. 1 unmet shift flagged for manual review."
}
```

Unmet shifts are not dropped silently. They surface as a named block a manager has to look at.

## UUID hallucination protection

Claude is given real employee and shift UUIDs as context, but language models can produce plausible-looking IDs that do not correspond to an actual record, particularly under longer context windows or unusual edge cases. Validation runs in bulk, not one UUID at a time: the engine fetches the full set of valid shift and employee IDs for that tenant in one query, filtered to active employees only, and checks every proposed assignment against that set in memory. Bulk validation does two things a per-record loop doesn't. It avoids a race condition, since checking fifty UUIDs one at a time against a live database means the data could change between the first check and the last, while one snapshot check eliminates that entirely. And an inactive employee's UUID fails the same way a hallucinated one does, both get rejected and surface in the warnings block with a clear reason rather than entering the published schedule silently.

## The cross-tenant leak, and the regression that almost reintroduced it

During a review of the RPC layer, I found that the `SECURITY DEFINER` functions handling tenant data were executing as the `postgres` role, which carries `BYPASSRLS` by Postgres's own design. That meant row-level security was never being evaluated on those code paths at all, regardless of how carefully the RLS policies themselves were written. The fix added an explicit tenant filter inside the function body itself, across all eleven affected functions, so isolation no longer depended on a database privilege behaviour I hadn't fully accounted for:

```sql
create or replace function get_tenant_shifts(p_tenant_id uuid)
returns setof shifts
language plpgsql
security definer
as $$
begin
  return query
  select * from shifts
  where tenant_id = p_tenant_id;
end;
$$;
```

That fix held until it almost didn't. A later migration rewrote the shift-related RPCs for an unrelated change and dropped those same explicit filters in the process. I caught it in review before that migration ran. The first fix mattered. The discipline to re-check for it on every subsequent change to that code path mattered more, because a fix that only holds once isn't actually a fix.

## Human approval, by design

Nothing publishes automatically. Claude proposes, the dashboard shows assignments next to unmet shifts and warnings, and a manager has to explicitly approve and publish. That boundary was decided on day one, not added after the fact. The product also includes a timezone-aware Excel export, since the manager scheduling a shift and the employee working it are frequently in different timezones, and a settings page where each tenant ranks their own optimisation priorities and manages custom roles.

## What's still unfinished

The backend, 18+ Supabase migrations, six routers with full CRUD, the constraint and reasoning engine, the approve and publish workflow, the Excel export, is substantially complete. The frontend is scaffolded in Next.js but two pieces are genuinely unfinished: the UX for creating weekly shift patterns, and the UX for multi-day availability entry. There is also a backend gap I haven't built yet and didn't want to let quietly disappear once the MVP shipped: a minimum rest period between shifts isn't enforced as a hard constraint, so the engine could currently schedule someone for a closing shift immediately followed by an early opening the next day. That's within their availability and within their hours cap, but it's the kind of thing that's legal in some jurisdictions and a bad idea in basically all of them. I flagged it as the next hard constraint to build rather than fixing it quietly or leaving it undocumented. Naming what's actually unfinished, instead of implying everything is done, is part of how I think about representing this work honestly.

## Why I'm submitting this

KPMG's AI Builder team is described as redesigning workflows and decision systems with autonomous agents inside a regulated enterprise, where appropriate levels of autonomy and risk are core design constraints, not afterthoughts. This system is one real attempt at exactly that: a hard boundary between deterministic eligibility and AI judgment, a structured output a human can actually audit, a validation layer that catches a known LLM failure mode before it reaches production, and an approval gate that keeps a human as the last decision before anything goes live. I would rather build more of this than talk about having built it once.
