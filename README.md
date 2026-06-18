# King Makers Scheduling Agent

**A multi-tenant, AI-powered workforce scheduling system.**

Built and operated through [King Makers](https://kingmakersinc.ca), an AI-native consulting and product company, since early 2026. This is a commercial AIaaS (AI as a Service) product, not an academic exercise. The AI agent's scheduling decisions, confidence scores, gap analysis, and reasoning ARE the product. The dashboard is a control surface for the agent, not just a CRUD app.

> **Note on code samples:** This portfolio contains curated source files from the production codebase. Snippets are real production code, not reconstructions. The full deployable repository is private. Infrastructure credentials, test data, and standard CRUD endpoints are excluded.

---

## How the Scheduling Engine Works

The engine operates in three distinct phases. Understanding this separation is critical because it defines what the AI actually does versus what is rule-based.

### Phase 1: Constraint Filtering (Python, no AI)

The engine eliminates ineligible employee-shift pairs using hard constraints, evaluated in this order:

1. **Time-off check** - does the employee have an approved time-off request covering the shift date?
2. **Availability check** - does the employee's recurring availability window cover at least 75% of the shift? (Full containment is not required. The overlap percentage and any uncovered gap are computed and carried forward.)
3. **Role check** - does the employee's role match any of the shift's required roles? (Case-insensitive. A shift can require multiple roles, e.g., 2 cashiers + 1 manager.)
4. **Hours/days cap check** - would assigning this employee exceed their max_hours_per_week or max_days_per_week? (Dynamic accumulator across all shifts in the week.)

All date and time comparisons are performed in the tenant's local timezone (converted from UTC via `zoneinfo`), not in UTC. This prevents a 10pm EDT shift from being evaluated as a Wednesday shift when it is actually Tuesday locally.

Only pairs that survive all four constraints reach Phase 2.

### Phase 2: Claude Reasons and Assigns (the core)

All eligible pairs are passed to Claude (`claude-sonnet-4-5`) via the Anthropic API with a structured prompt containing:

- The shift list with `role_requirements` (a JSON array of `{role, min, max}` per shift)
- The employee list with roles, hours caps, and days caps
- The valid pairs, each annotated with `overlap_pct` (fraction of the shift covered by the employee's availability) and `availability_gap` (human-readable description of uncovered time, e.g., "Available 10am-7pm, shift 9am-6pm; uncovered 9am-10am at start")
- The tenant's ranked optimization priorities (an ordered array, not weighted values)

Claude decides:
- Which employee goes to which shift
- Confidence scores: high (best fit), medium (acceptable), low (only option or suboptimal), factoring availability overlap into the score
- Reasoning notes per assignment, including gap descriptions for partial coverage
- Unmet shifts with reasons and suggested actions (per role, not just per shift)
- Warnings for understaffing, near-limit employees, and partial coverage assignments

The optimization priorities are processed in sequence order:

```json
[
  "minimize_understaffing",
  "minimize_overstaffing",
  "balance_hours",
  "prefer_availability"
]
```

This is a deliberate architectural choice: correctness (coverage) always comes before quality (balance, preferences). The priorities are tenant-configurable via a JSONB column, with validation and distinct fallback reasons ("not_configured" vs "invalid_configuration").

### Phase 3: Post-Validation (Python, no AI)

Every UUID in Claude's response is validated against the database before any write. The engine:

- Extracts all shift_id and employee_id values from Claude's assignments
- Checks each against the known valid sets (built from the same DB fetch that fed Phase 1)
- Rejects any hallucinated or invalid IDs
- Writes valid assignments to `schedule_assignments` (idempotent: deletes existing assignments before inserting)

This three-phase design means: constraints handle eligibility (who CAN be assigned), Claude handles optimization and judgment (who SHOULD be assigned and why), post-validation handles trust (did Claude hallucinate anything).

**See:** `agent/scheduler.py`

---

## Architecture

```
kingmakers-scheduling-agent/
├── agent/              # AI scheduling engine (Claude-powered)
│   └── scheduler.py    # Constraint filtering + Claude API + post-validation
├── api/                # Python FastAPI backend
│   ├── routers/        # 7 route handlers (tenants, employees, shifts, availability,
│   │                   #   schedules, time_off_requests, me)
│   ├── models/         # Pydantic request/response models
│   ├── services/       # Business logic (schedule export, user seeding)
│   ├── middleware/      # JWT auth middleware (ES256 via JWKS)
│   └── auth.py         # Token verification and user resolution
├── frontend/           # Next.js 16 dashboard (App Router, TypeScript, Tailwind v4)
│   └── src/
│       ├── app/dashboard/  # Employees, Shifts, Availability, Schedules,
│       │                   #   Time Off, Settings pages
│       ├── components/     # Sidebar, TopBar, SessionProvider, DayPills
│       └── lib/            # Typed API client, Supabase clients, types
├── database/           # 19 sequential SQL migrations
│   └── migrations/
└── tests/
```

### Technology Stack

| Layer | Technology |
|---|---|
| AI Engine | Python + Anthropic Claude API (claude-sonnet-4-5) |
| Backend | Python 3.14, FastAPI |
| Frontend | Next.js 16 (App Router), TypeScript, Tailwind v4 |
| Database | Supabase (PostgreSQL + Row Level Security + Auth) |
| Auth | JWT (ES256 via Supabase JWKS), invite-only model |
| Export | openpyxl (timezone-aware .xlsx generation) |

---

## Multi-Tenant Security

Every table has a `tenant_id` column. Row Level Security is enabled on every table. But RLS alone is not sufficient.

### The Cross-Tenant Leak (found and fixed)

During PATCH endpoint verification, I discovered that `GET /api/v1/employees/{id}` with a different tenant's context returned 200 and exposed that tenant's data.

**Root cause:** Every combined RPC function (migrations 003-006, 010-011) is `SECURITY DEFINER` owned by `postgres`, which has `BYPASSRLS`. RLS policies are never evaluated inside these functions. The `set_tenant_context()` GUC was being set, but in a separate transaction from the actual query, so it had no effect.

**Fix (migration 012):** Added an explicit `WHERE tenant_id = p_tenant_id::uuid` predicate to all 11 affected `list_*`/`get_*`/`update_*` RPCs via `CREATE OR REPLACE FUNCTION`. Verified cross-tenant isolation on every endpoint: list queries return only the requesting tenant's rows, and get/update queries return 404 (not 200 with cross-tenant data) when called with another tenant's record ID.

This fix is preserved in every subsequent migration that rewrites an RPC (016, 018, 019). The migration 012 security pattern is documented as a mandatory convention.

**See:** `migrations/012_rpc_tenant_filters.sql`

---

## Schedule Lifecycle

The scheduling workflow follows a human-in-the-loop approval pattern:

```
draft -> pending_approval -> approved -> published
```

This is a forward-only state machine implemented as a single `SECURITY DEFINER` RPC (`transition_schedule_status`, migration 015) that:

- Validates the current status matches the expected `from_status` (guards against race conditions)
- Only allows the three valid forward transitions
- Stamps `approved_at` + `approved_by` on approve (FK references `public.users`, not `employees`, because the approver is the authenticated user)
- Stamps `published_at` on publish
- Raises coded exceptions (`SCHEDULE_NOT_FOUND`, `STATUS_MISMATCH`, `INVALID_TRANSITION`, `MISSING_APPROVER`) mapped to HTTP statuses (404, 409, 400, 400) by a shared error handler

Three thin POST endpoints (`/submit`, `/approve`, `/publish`) each call the same RPC with hardcoded from/to status values. The `/publish` endpoint has a seam for future Resend email notifications.

The frontend shows one action button per state (amber "Submit for Approval", blue "Approve Schedule", green "Publish Schedule") with an inline confirmation step before publish (terminal, will eventually trigger emails).

**See:** `migrations/015_schedule_status_transitions.sql`, `backend/schedules_router.py`

---

## Multi-Role Shifts

A single shift can require multiple roles with independent staffing ranges:

```json
{
  "role_requirements": [
    {"role": "cashier", "min": 2, "max": 3},
    {"role": "manager", "min": 1, "max": 1}
  ]
}
```

This replaced a single `required_role` + `min_staff` + `max_staff` design (migration 016: backfill existing data into the JSONB array, drop old columns and constraints, rewrite all shift RPCs with security filters preserved).

The scheduler builds a set of required roles per shift and matches employees against any role in the set. Claude receives the full `role_requirements` array and assigns the right count per role, reporting per-role shortfalls in `unmet_shifts`.

Roles are tenant-defined (not hardcoded). Each tenant manages their own role vocabulary through the Settings page, stored as a `custom_roles` JSONB array on the tenants table (migration 017). These flow into shift creation forms and employee role dropdowns throughout the app.

**See:** `migrations/016_shift_multi_role.sql`, `backend/shift_model.py`

---

## Authentication Architecture

The system uses an invite-only model with three trust planes:

1. **Service-role operations** (tenant provisioning, first-admin seeding) use the Supabase secret key with constant-time comparison
2. **Authenticated operations** (all CRUD, schedule generation, config) use JWT bearer tokens verified via ES256/JWKS
3. **Frontend route protection** uses Supabase Auth with cookie-backed SSR sessions

The first-admin seeding flow (`POST /api/v1/tenants/{tenant_id}/seed-admin`) demonstrates production-grade bootstrapping:
- Validates the tenant exists (404)
- Rejects if the tenant already has any user (409, first-admin-only)
- Creates the auth user via `generate_link(type=invite)`
- Inserts the `public.users` row
- **Compensating delete of the auth user if the insert fails** (no cross-system transaction support, so no orphaned identities)

**See:** `backend/seed_admin_service.py`, `backend/middleware_auth.py`, `backend/auth.py`

---

## Schedule Export

Generated schedules are downloadable as timezone-aware Excel files via `GET /api/v1/schedules/{schedule_id}/export`.

The export converts all shift datetimes from UTC to the tenant's local timezone before rendering, so a shift created as "9am-6pm" in Toronto displays as "9am-6pm" in the Excel (not "1pm-10pm" UTC). The color categorization (Morning/Afternoon/Night) also uses local time.

The workbook layout is an employee-centric weekly grid: employees grouped by role with section headers, shift time ranges or "DO" (day off) per cell, color-coded by time of day, with a shift legend.

**See:** `backend/schedule_export.py`

---

## Batch Creation UX

Both shifts and availability support multi-day creation in a single form submission:

**Shift weekly pattern:** Pick a week, select days via pill-style toggles (each showing the computed calendar date), set times (same for all or per-day), define role requirements once, create N shifts. Sequential API calls with progress feedback ("Creating 2 of 5...") and continue-on-failure with a summary.

**Availability multi-day:** Select an employee, pick days, set times (same or per-day), toggle recurring. Shows an informational note when the employee already has entries for selected days. Same sequential creation pattern with progress and error handling.

**See:** `frontend/shifts_page.tsx`, `frontend/schedules_page.tsx`

---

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

## What is Complete

- 19 Supabase migrations (schema, RPCs, security fixes, multi-role evolution)
- 7 FastAPI routers with full CRUD, PATCH partial updates, and tenant-scoped RLS
- AI scheduling engine with 4 hard constraints, Claude reasoning, UUID hallucination protection
- Timezone-aware scheduling and export (tenant timezone via zoneinfo)
- 75% availability overlap threshold with gap reporting to Claude
- Multi-role shifts with tenant-defined custom roles
- Forward-only schedule state machine (draft, pending_approval, approved, published)
- JWT auth with ES256/JWKS verification, invite-only model, compensating deletes
- Cross-tenant isolation verified on every endpoint after security fix
- Next.js 16 dashboard with schedule generation, confidence badges, warnings, weekly grid, Excel export
- Tenant configuration (optimization priorities ranking, custom role management)
- Batch creation for shifts (weekly pattern) and availability (multi-day)
- Full edit/delete support for shifts and availability

## What is Still Unfinished

- **Production deployment** to Render (FastAPI) and Vercel (Next.js). CORS origins, environment variables, and Supabase connection pooling need production configuration.
- **Resend email notifications** on schedule publish. DNS records (DKIM, SPF, MX) are configured on the domain. The publish endpoint has a marked integration seam. Architecture confirmed, not yet wired.
- **Employee self-service view.** Staff-role users would log in, see their own schedule, and download it. The `public.users` table already supports admin/manager/staff roles. The frontend would render a different view based on role.
- **Constraint 5: minimum rest period** between shifts. An employee should not be assigned a shift starting within X hours of their previous shift ending.

---

## About King Makers

[King Makers](https://kingmakersinc.ca) is an AI-native strategy, analytics, and digital product company founded in January 2026. The Scheduling Agent is one of five products in the King Makers product suite, part of the Organizational Clarity system. The mission is democratizing elite-level consulting for founders and companies who cannot access conventional firms, with success defined as measurable economic outcomes for clients.

This product is not being built for acquisition. It is being built for deployment.

---

*Built by Temitomiwa Adesina. Strategy and AI practitioner operating at the intersection of enterprise operations, technology, and data-driven decision-making. MSc Management (Ivey Business School), Graduate Certificate in Business Analytics (Cambrian College), BSc Business Administration (Bowen University). Career experience delivering measurable outcomes across Tesla, Kantana Group (Bangkok), Kognitive Tech, PZ Wilmar, and Coca-Cola, spanning strategy consulting, commercial operations, territory growth, and AI-enabled business strategy. Currently building AI agents as both commercial products and daily working tools.*
