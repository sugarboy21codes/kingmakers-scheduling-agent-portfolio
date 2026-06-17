"""Reusable FastAPI dependencies.

Kept separate from api/auth.py so that module stays framework-agnostic
(pure token verification / user resolution), while FastAPI-specific wiring
lives here.
"""

import hmac

from fastapi import Header, HTTPException

from api.database import SUPABASE_SECRET_KEY


def require_service_role(authorization: str = Header(default="")) -> None:
    """Authorize a request as the platform/service-role operator.

    Gates privileged provisioning endpoints (e.g. seeding a tenant's first
    admin) that sit on a different trust plane than ordinary tenant traffic.
    These routes live under /api/v1/tenants, which AuthMiddleware leaves open,
    so they MUST guard themselves — this dependency is that guard.

    The caller presents the Supabase service-role key as a bearer token:

        Authorization: Bearer <SUPABASE_SECRET_KEY>

    The comparison is constant-time to avoid leaking the secret via timing.
    Raises 401 if the header is missing, malformed, or does not match.
    """
    scheme, _, token = authorization.partition(" ")
    if scheme.lower() != "bearer" or not token.strip():
        raise HTTPException(
            status_code=401,
            detail="Missing or malformed Authorization header. "
            "Expected 'Bearer <service-role key>'.",
        )

    if not hmac.compare_digest(token.strip(), SUPABASE_SECRET_KEY):
        raise HTTPException(status_code=401, detail="Invalid service-role credential.")
