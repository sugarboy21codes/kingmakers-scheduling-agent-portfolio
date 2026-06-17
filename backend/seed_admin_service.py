"""User provisioning logic.

seed_tenant_admin implements the bootstrapping half of tenant provisioning:
creating the very first admin of a brand-new tenant. It runs entirely through
the service-role admin client (bypasses RLS), because no admin of the tenant
exists yet to satisfy the RLS write policies on public.users (see migration
013's bootstrapping note).
"""

import os
from uuid import UUID

from fastapi import HTTPException
from supabase_auth.errors import AuthApiError

from api.database import admin_client
from api.models.user import SeedAdminResponse

# Where the invite link should land the new admin so they can set a password.
# The /accept-invite page is the only one that exchanges the invite token for a
# session and runs updateUser({password}). Must be present in the Supabase Auth
# Redirect-URL allowlist or Supabase silently falls back to the Site URL.
_FRONTEND_URL: str = os.environ.get("FRONTEND_URL", "http://localhost:3000").rstrip(
    "/"
)
_INVITE_REDIRECT_TO: str = f"{_FRONTEND_URL}/accept-invite"


def seed_tenant_admin(
    tenant_id: UUID, email: str, full_name: str
) -> SeedAdminResponse:
    """Create the first admin for a tenant.

    Steps:
      1. Confirm the tenant exists.
      2. Refuse if the tenant already has any user (seed is first-admin only).
      3. Create the Supabase Auth user and obtain an invite link in one call
         (generate_link type=invite — no email is sent and no password is
         transmitted; the new admin uses the link to set their password).
      4. Insert the matching public.users row with role='admin'.
      5. If the insert fails, delete the just-created auth user so we never
         leave an orphaned auth identity (there is no cross-system
         transaction spanning Auth and Postgres).
    """
    tenant_id_str = str(tenant_id)

    # 1. Tenant must exist.
    tenant = (
        admin_client.table("tenants")
        .select("id")
        .eq("id", tenant_id_str)
        .maybe_single()
        .execute()
    )
    if not (tenant and tenant.data):
        raise HTTPException(status_code=404, detail="Tenant not found.")

    # 2. Seed is only for a brand-new tenant with no users yet.
    existing = (
        admin_client.table("users")
        .select("id")
        .eq("tenant_id", tenant_id_str)
        .limit(1)
        .execute()
    )
    if existing.data:
        raise HTTPException(
            status_code=409,
            detail="Tenant already has at least one user; seed-admin is only "
            "for a brand-new tenant.",
        )

    # 3. Create the auth user + invite link in a single admin call.
    try:
        link = admin_client.auth.admin.generate_link(
            {
                "type": "invite",
                "email": email,
                "options": {
                    "data": {"full_name": full_name},
                    "redirect_to": _INVITE_REDIRECT_TO,
                },
            }
        )
    except AuthApiError as exc:
        # Most commonly: the email is already registered in Supabase Auth.
        raise HTTPException(
            status_code=409,
            detail=f"Could not create auth user: {exc.message}",
        ) from exc

    auth_user_id = link.user.id
    action_link = link.properties.action_link

    # 4. Insert the public.users profile row (service_role INSERT, migration 014).
    try:
        inserted = (
            admin_client.table("users")
            .insert(
                {
                    "id": auth_user_id,
                    "tenant_id": tenant_id_str,
                    "email": email,
                    "full_name": full_name,
                    "role": "admin",
                    "is_active": True,
                }
            )
            .execute()
        )
        if not inserted.data:
            raise RuntimeError("insert returned no row")
    except Exception as exc:
        # 5. Compensating cleanup: remove the orphaned auth user.
        try:
            admin_client.auth.admin.delete_user(auth_user_id)
        except Exception:
            # Best effort; surface the original failure regardless.
            pass
        raise HTTPException(
            status_code=500,
            detail="Failed to create the admin profile row; auth user rolled "
            "back.",
        ) from exc

    row = inserted.data[0]
    return SeedAdminResponse(
        user_id=row["id"],
        tenant_id=row["tenant_id"],
        email=row["email"],
        full_name=row["full_name"],
        role=row["role"],
        is_active=row["is_active"],
        action_link=action_link,
    )
