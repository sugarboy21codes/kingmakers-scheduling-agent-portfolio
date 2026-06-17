"""Supabase Auth JWT verification and user resolution.

This module is the trust boundary for the API. Every protected request must
carry a Supabase Auth access token (a JWT) in the Authorization header. We
verify that token's signature and claims locally, then resolve the caller's
application identity (tenant_id + role) from public.users.

Why the tenant_id is NOT taken from a request header
----------------------------------------------------
The previous TenantMiddleware trusted an X-Tenant-ID header, which any client
could forge to read another tenant's data. Here the tenant_id is derived from
the authenticated user's row in public.users, keyed by the JWT's `sub` (which
equals auth.uid()). A caller therefore can only ever act within the tenant
their account belongs to.

Signature verification
----------------------
Modern Supabase projects sign access tokens with asymmetric keys (ES256/RS256)
published at the project's JWKS endpoint; we verify those against the public
keys (no shared secret required). Legacy projects sign with a symmetric HS256
secret; if SUPABASE_JWT_SECRET is configured we verify those too. The algorithm
is read from the token header and the appropriate path is chosen.
"""

import os
from functools import lru_cache

import jwt
from jwt import PyJWKClient

from api.database import admin_client

# SUPABASE_URL is already required by api.database; mirror the lookup here so
# this module's configuration is self-contained and explicit.
_SUPABASE_URL: str = os.environ["SUPABASE_URL"].rstrip("/")

# Optional: only needed for legacy projects that still sign JWTs with HS256.
_SUPABASE_JWT_SECRET: str | None = os.environ.get("SUPABASE_JWT_SECRET")

_JWKS_URL: str = f"{_SUPABASE_URL}/auth/v1/.well-known/jwks.json"
_ISSUER: str = f"{_SUPABASE_URL}/auth/v1"
_AUDIENCE: str = "authenticated"

# Asymmetric algorithms Supabase may use for signing keys.
_ASYMMETRIC_ALGS: tuple[str, ...] = ("ES256", "RS256")

# Small leeway (seconds) to tolerate minor clock skew between us and Supabase.
_LEEWAY_SECONDS: int = 10


class AuthError(Exception):
    """Raised when a request cannot be authenticated or authorized.

    Carries the HTTP status code and a client-safe detail message so the
    middleware can translate it directly into a JSON response.
    """

    def __init__(self, status_code: int, detail: str) -> None:
        super().__init__(detail)
        self.status_code = status_code
        self.detail = detail


@lru_cache(maxsize=1)
def _jwks_client() -> PyJWKClient:
    """Return a process-wide PyJWKClient.

    PyJWKClient fetches the JWKS once and caches the keys, so steady-state
    verification involves no network call. Cached here so we build it lazily
    and only once.
    """
    return PyJWKClient(_JWKS_URL)


def verify_jwt(token: str) -> dict:
    """Verify a Supabase access token and return its decoded claims.

    Raises AuthError(401) if the token is missing, malformed, expired, or
    otherwise fails signature/claim validation. Raises AuthError(500) if an
    HS256 token is presented but the server has no SUPABASE_JWT_SECRET
    configured to verify it.

    This performs only token-level checks (signature, exp, aud, iss, sub). It
    does not touch the database — application identity is resolved separately
    by resolve_user().
    """
    try:
        unverified_header = jwt.get_unverified_header(token)
    except jwt.PyJWTError as exc:
        raise AuthError(401, "Invalid authentication token.") from exc

    alg = unverified_header.get("alg")
    # exp/sub are mandatory; aud and iss are validated explicitly below.
    decode_options = {"require": ["exp", "sub"]}

    try:
        if alg == "HS256":
            if not _SUPABASE_JWT_SECRET:
                raise AuthError(
                    500,
                    "Server is not configured to verify HS256 tokens "
                    "(SUPABASE_JWT_SECRET is not set).",
                )
            return jwt.decode(
                token,
                _SUPABASE_JWT_SECRET,
                algorithms=["HS256"],
                audience=_AUDIENCE,
                issuer=_ISSUER,
                leeway=_LEEWAY_SECONDS,
                options=decode_options,
            )

        if alg in _ASYMMETRIC_ALGS:
            signing_key = _jwks_client().get_signing_key_from_jwt(token)
            return jwt.decode(
                token,
                signing_key.key,
                algorithms=list(_ASYMMETRIC_ALGS),
                audience=_AUDIENCE,
                issuer=_ISSUER,
                leeway=_LEEWAY_SECONDS,
                options=decode_options,
            )

        raise AuthError(401, f"Unsupported token signing algorithm: {alg!r}.")
    except AuthError:
        raise
    except jwt.ExpiredSignatureError as exc:
        raise AuthError(401, "Authentication token has expired.") from exc
    except jwt.PyJWTError as exc:
        raise AuthError(401, "Invalid authentication token.") from exc


def resolve_user(claims: dict) -> dict:
    """Resolve the authenticated user's application identity.

    Looks up public.users by the JWT subject (auth.uid()) using the admin
    client, which bypasses RLS — necessary because we must read the row before
    any tenant context exists, and the lookup is keyed by a trusted, verified
    subject rather than a client-supplied value.

    Returns the user row (id, tenant_id, role, email, full_name, is_active).
    Raises AuthError(403) if no profile row exists for the account or the
    account is inactive.
    """
    user_id = claims["sub"]

    result = (
        admin_client.table("users")
        .select("id, tenant_id, role, email, full_name, is_active")
        .eq("id", user_id)
        .maybe_single()
        .execute()
    )
    row = result.data if result else None

    if not row:
        raise AuthError(403, "No user profile is associated with this account.")
    if not row.get("is_active", False):
        raise AuthError(403, "User account is inactive.")

    return row
