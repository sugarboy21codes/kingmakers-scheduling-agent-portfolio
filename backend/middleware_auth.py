"""Authentication middleware.

Replaces the trust-the-header model of TenantMiddleware. For every protected
request it requires a valid Supabase Auth bearer token, verifies it, resolves
the caller's application identity, and publishes it on request.state:

    request.state.user_id        – auth.uid() / public.users.id
    request.state.tenant_id      – the user's tenant (authoritative; from the DB)
    request.state.user_role      – 'admin' | 'manager' | 'staff'
    request.state.user_email     – the user's email
    request.state.user_full_name – the user's full name (may be None)

Existing routers read request.state.tenant_id exactly as before, so they need
no changes — the value is now derived from a verified token instead of a
forgeable header.

Blocking work (signature verification key fetches, the public.users lookup) is
synchronous, so it is dispatched to a threadpool to avoid blocking the event
loop inside this async middleware.
"""

from starlette.concurrency import run_in_threadpool
from starlette.middleware.base import BaseHTTPMiddleware
from starlette.requests import Request
from starlette.responses import JSONResponse

from api.auth import AuthError, resolve_user, verify_jwt

# Paths that do not require an authenticated user.
#   /api/v1/tenants  – tenant provisioning runs before any user exists and uses
#                      the admin client (bypasses RLS). It is an internal/admin
#                      surface and is intentionally left open here.
#   /health, /docs, /openapi.json, /redoc – liveness and API documentation.
UNPROTECTED_PREFIXES: tuple[str, ...] = (
    "/health",
    "/api/v1/tenants",
    "/docs",
    "/openapi.json",
    "/redoc",
)

# Paths that fall under an unprotected prefix but must still require auth. The
# tenant priorities endpoints live under /api/v1/tenants (otherwise open), yet
# they are tenant-scoped self-service: they derive the tenant from the verified
# JWT (request.state.tenant_id) rather than a URL id, so they must be protected.
PROTECTED_EXCEPTIONS: tuple[str, ...] = (
    "/api/v1/tenants/priorities",
    "/api/v1/tenants/roles",
)


def _clear_identity(request: Request) -> None:
    """Ensure identity attributes always exist on request.state.

    Lets handlers on unprotected paths read these attributes without guarding
    against AttributeError.
    """
    request.state.user_id = None
    request.state.tenant_id = None
    request.state.user_role = None
    request.state.user_email = None
    request.state.user_full_name = None


class AuthMiddleware(BaseHTTPMiddleware):
    async def dispatch(self, request: Request, call_next):
        # CORS preflight: a browser OPTIONS request carries no Authorization
        # header and must be answered by CORSMiddleware (which wraps this one),
        # never gated by auth. CORSMiddleware normally short-circuits it before
        # we are reached; this guard is a defensive second layer so a preflight
        # is never 401'd even if ordering changes.
        if request.method == "OPTIONS":
            _clear_identity(request)
            return await call_next(request)

        path = request.url.path
        is_unprotected = any(
            path.startswith(p) for p in UNPROTECTED_PREFIXES
        ) and not any(path.startswith(p) for p in PROTECTED_EXCEPTIONS)
        if is_unprotected:
            _clear_identity(request)
            return await call_next(request)

        auth_header = request.headers.get("Authorization", "")
        scheme, _, token = auth_header.partition(" ")
        if scheme.lower() != "bearer" or not token.strip():
            return JSONResponse(
                status_code=401,
                content={
                    "detail": "Missing or malformed Authorization header. "
                    "Expected 'Bearer <token>'."
                },
            )

        try:
            claims = await run_in_threadpool(verify_jwt, token.strip())
            user = await run_in_threadpool(resolve_user, claims)
        except AuthError as exc:
            return JSONResponse(
                status_code=exc.status_code, content={"detail": exc.detail}
            )

        request.state.user_id = user["id"]
        request.state.tenant_id = user["tenant_id"]
        request.state.user_role = user["role"]
        request.state.user_email = user["email"]
        request.state.user_full_name = user.get("full_name")

        return await call_next(request)
