import { createClient } from "@/lib/supabase/client";
import type {
  Availability,
  AvailabilityCreateInput,
  AvailabilityUpdateInput,
  Employee,
  EmployeeCreateInput,
  EmployeeUpdateInput,
  GenerateScheduleResult,
  Me,
  OptimizationPriority,
  Schedule,
  ScheduleCreateInput,
  Shift,
  ShiftCreateInput,
  ShiftUpdateInput,
  TimeOffRequest,
  TimeOffRequestCreateInput,
  UUID,
} from "@/lib/types";

const API_BASE = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:8000";

/**
 * Error thrown for any non-2xx backend response. `status` is the HTTP status
 * and `detail` is the FastAPI `detail` message when present (these models all
 * return `{ "detail": "..." }` on error).
 */
export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly body?: unknown,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/** Read the current access token from the cookie-backed browser session. */
async function getAccessToken(): Promise<string | null> {
  const supabase = createClient();
  // getSession() returns the cached session and is kept fresh by the client's
  // background auto-refresh; we additionally refresh reactively on a 401 below.
  const {
    data: { session },
  } = await supabase.auth.getSession();
  return session?.access_token ?? null;
}

/**
 * Core fetch wrapper.
 *
 * Token handling (the three-layer refresh model):
 *  - Attaches the current access token as `Authorization: Bearer <jwt>`.
 *  - On a 401 (token rejected by the backend) it makes ONE attempt to
 *    refreshSession() and retries. If the refresh fails, the session is dead:
 *    we redirect to /login and throw.
 *
 * `body` is JSON-serialized automatically when provided as a plain object.
 */
async function request<T>(
  path: string,
  options: { method?: string; body?: unknown; retry?: boolean } = {},
): Promise<T> {
  const { method = "GET", body, retry = true } = options;

  const token = await getAccessToken();
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (token) headers["Authorization"] = `Bearer ${token}`;

  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  if (res.status === 401 && retry) {
    const supabase = createClient();
    const { data, error } = await supabase.auth.refreshSession();
    if (!error && data.session) {
      return request<T>(path, { ...options, retry: false });
    }
    if (typeof window !== "undefined") {
      window.location.href = "/login";
    }
    throw new ApiError(401, "Your session has expired. Please sign in again.");
  }

  if (!res.ok) {
    const errBody = await res.json().catch(() => null);
    const detail =
      (errBody && typeof errBody === "object" && "detail" in errBody
        ? String((errBody as { detail: unknown }).detail)
        : null) ?? res.statusText;
    throw new ApiError(res.status, detail, errBody);
  }

  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

/**
 * Like `request`, but returns the raw Response (after the same auth + single
 * 401-retry handling) instead of parsing JSON. Use for binary downloads such
 * as the .xlsx schedule export, where the caller needs the blob and headers.
 */
async function requestRaw(
  path: string,
  options: { method?: string; retry?: boolean } = {},
): Promise<Response> {
  const { method = "GET", retry = true } = options;

  const token = await getAccessToken();
  const headers: Record<string, string> = {};
  if (token) headers["Authorization"] = `Bearer ${token}`;

  const res = await fetch(`${API_BASE}${path}`, { method, headers });

  if (res.status === 401 && retry) {
    const supabase = createClient();
    const { data, error } = await supabase.auth.refreshSession();
    if (!error && data.session) {
      return requestRaw(path, { ...options, retry: false });
    }
    if (typeof window !== "undefined") {
      window.location.href = "/login";
    }
    throw new ApiError(401, "Your session has expired. Please sign in again.");
  }

  if (!res.ok) {
    const errBody = await res.json().catch(() => null);
    const detail =
      (errBody && typeof errBody === "object" && "detail" in errBody
        ? String((errBody as { detail: unknown }).detail)
        : null) ?? res.statusText;
    throw new ApiError(res.status, detail, errBody);
  }

  return res;
}

/** Extract the filename from a Content-Disposition header, if present. */
function filenameFromContentDisposition(header: string | null): string | null {
  if (!header) return null;
  // Prefer RFC 5987 `filename*=UTF-8''...`, fall back to plain `filename="..."`.
  const star = /filename\*=(?:UTF-8'')?([^;]+)/i.exec(header);
  if (star) return decodeURIComponent(star[1].trim().replace(/^"|"$/g, ""));
  const plain = /filename="?([^";]+)"?/i.exec(header);
  return plain ? plain[1] : null;
}

// ---------------------------------------------------------------------------
// tenant_id injection
//
// The backend create endpoints accept tenant_id in the body, but it is the
// caller's authenticated tenant that is authoritative. We resolve it once from
// /api/v1/me and cache the promise so create calls can inject it transparently.
// ---------------------------------------------------------------------------

let mePromise: Promise<Me> | null = null;

function getMe(): Promise<Me> {
  if (!mePromise) {
    mePromise = request<Me>("/api/v1/me");
  }
  return mePromise;
}

async function tenantId(): Promise<UUID> {
  return (await getMe()).tenant_id;
}

/**
 * Clear the cached identity. Call on sign-out so a subsequent sign-in (e.g. a
 * different user in the same tab) does not reuse the previous tenant_id.
 */
export function clearIdentityCache(): void {
  mePromise = null;
}

async function withTenant<T extends object>(payload: T): Promise<T & { tenant_id: UUID }> {
  return { ...payload, tenant_id: await tenantId() };
}

// ---------------------------------------------------------------------------
// Typed resource methods
// ---------------------------------------------------------------------------

export const api = {
  /** Resolve the authenticated caller's identity (uses the cached value). */
  me: (): Promise<Me> => getMe(),

  employees: {
    list: (): Promise<Employee[]> => request("/api/v1/employees"),
    get: (id: UUID): Promise<Employee> => request(`/api/v1/employees/${id}`),
    create: async (input: EmployeeCreateInput): Promise<Employee> =>
      request("/api/v1/employees", {
        method: "POST",
        body: await withTenant(input),
      }),
    update: (id: UUID, input: EmployeeUpdateInput): Promise<Employee> =>
      request(`/api/v1/employees/${id}`, { method: "PATCH", body: input }),
  },

  shifts: {
    list: (): Promise<Shift[]> => request("/api/v1/shifts"),
    get: (id: UUID): Promise<Shift> => request(`/api/v1/shifts/${id}`),
    create: async (input: ShiftCreateInput): Promise<Shift> =>
      request("/api/v1/shifts", {
        method: "POST",
        body: await withTenant(input),
      }),
    update: (id: UUID, input: ShiftUpdateInput): Promise<Shift> =>
      request(`/api/v1/shifts/${id}`, { method: "PATCH", body: input }),
  },

  schedules: {
    list: (): Promise<Schedule[]> => request("/api/v1/schedules"),
    get: (id: UUID): Promise<Schedule> => request(`/api/v1/schedules/${id}`),
    create: async (input: ScheduleCreateInput): Promise<Schedule> =>
      request("/api/v1/schedules", {
        method: "POST",
        body: await withTenant(input),
      }),
    /** Run the AI scheduling engine for an existing schedule. */
    generate: (id: UUID): Promise<GenerateScheduleResult> =>
      request(`/api/v1/schedules/${id}/generate`, { method: "POST" }),
    /**
     * Download the schedule as an .xlsx (employee-centric grid). Returns the
     * blob plus the server-provided filename (from Content-Disposition), which
     * may be null — the caller should fall back to its own name in that case.
     */
    export: async (
      id: UUID,
    ): Promise<{ blob: Blob; filename: string | null }> => {
      const res = await requestRaw(`/api/v1/schedules/${id}/export`);
      const blob = await res.blob();
      const filename = filenameFromContentDisposition(
        res.headers.get("Content-Disposition"),
      );
      return { blob, filename };
    },
    // Forward-only status transitions; each returns the updated schedule.
    /** draft -> pending_approval. */
    submit: (id: UUID): Promise<Schedule> =>
      request(`/api/v1/schedules/${id}/submit`, { method: "POST" }),
    /** pending_approval -> approved (approver is taken from the JWT server-side). */
    approve: (id: UUID): Promise<Schedule> =>
      request(`/api/v1/schedules/${id}/approve`, { method: "POST" }),
    /** approved -> published (terminal). */
    publish: (id: UUID): Promise<Schedule> =>
      request(`/api/v1/schedules/${id}/publish`, { method: "POST" }),
  },

  timeOffRequests: {
    list: (): Promise<TimeOffRequest[]> => request("/api/v1/time-off-requests"),
    get: (id: UUID): Promise<TimeOffRequest> =>
      request(`/api/v1/time-off-requests/${id}`),
    create: async (input: TimeOffRequestCreateInput): Promise<TimeOffRequest> =>
      request("/api/v1/time-off-requests", {
        method: "POST",
        body: await withTenant(input),
      }),
  },

  availability: {
    /** List availability for a specific employee (required query param). */
    list: (employeeId: UUID): Promise<Availability[]> =>
      request(`/api/v1/availability?employee_id=${employeeId}`),
    get: (id: UUID): Promise<Availability> =>
      request(`/api/v1/availability/${id}`),
    create: async (input: AvailabilityCreateInput): Promise<Availability> =>
      request("/api/v1/availability", {
        method: "POST",
        body: await withTenant(input),
      }),
    update: (id: UUID, input: AvailabilityUpdateInput): Promise<Availability> =>
      request(`/api/v1/availability/${id}`, { method: "PATCH", body: input }),
    /** Delete an availability record (204, returns void). */
    remove: (id: UUID): Promise<void> =>
      request(`/api/v1/availability/${id}`, { method: "DELETE" }),
  },

  tenants: {
    /** The current tenant's optimization priorities, in ranked order. */
    getPriorities: async (): Promise<OptimizationPriority[]> =>
      (
        await request<{ optimization_priorities: OptimizationPriority[] }>(
          "/api/v1/tenants/priorities",
        )
      ).optimization_priorities,
    /** Replace the current tenant's optimization priorities (order matters). */
    updatePriorities: async (
      priorities: OptimizationPriority[],
    ): Promise<OptimizationPriority[]> =>
      (
        await request<{ optimization_priorities: OptimizationPriority[] }>(
          "/api/v1/tenants/priorities",
          { method: "PATCH", body: { optimization_priorities: priorities } },
        )
      ).optimization_priorities,
    /** The current tenant's custom role vocabulary. */
    getRoles: async (): Promise<string[]> =>
      (await request<{ roles: string[] }>("/api/v1/tenants/roles")).roles,
    /** Replace the current tenant's custom role vocabulary (admin only). */
    updateRoles: async (roles: string[]): Promise<string[]> =>
      (
        await request<{ roles: string[] }>("/api/v1/tenants/roles", {
          method: "PATCH",
          body: { roles },
        })
      ).roles,
  },
};
