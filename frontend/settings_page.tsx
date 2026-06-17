"use client";

import { useCallback, useEffect, useState } from "react";

import { PrimaryButton, SecondaryButton, TextInput } from "@/components/ui/form";
import { api, ApiError } from "@/lib/api";
import type { OptimizationPriority } from "@/lib/types";

// Canonical set + default ordering (mirrors agent/scheduler.py DEFAULT_PRIORITIES).
const ALL_PRIORITIES: OptimizationPriority[] = [
  "minimize_understaffing",
  "minimize_overstaffing",
  "balance_hours",
  "prefer_availability",
];

const LABELS: Record<OptimizationPriority, string> = {
  minimize_understaffing: "Minimize understaffing",
  minimize_overstaffing: "Minimize overstaffing",
  balance_hours: "Balance hours across employees",
  prefer_availability: "Prefer employee availability preferences",
};

/** Ensure all four priorities show: stored order first, then any missing ones. */
function buildOrder(stored: OptimizationPriority[]): OptimizationPriority[] {
  const valid = stored.filter((p) => ALL_PRIORITIES.includes(p));
  const missing = ALL_PRIORITIES.filter((p) => !valid.includes(p));
  return [...valid, ...missing];
}

export default function SettingsPage() {
  const [order, setOrder] = useState<OptimizationPriority[] | null>(null);
  const [roles, setRoles] = useState<string[] | null>(null);
  const [newRole, setNewRole] = useState("");
  const [loadError, setLoadError] = useState<string | null>(null);

  const [savingPriorities, setSavingPriorities] = useState(false);
  const [prioritiesError, setPrioritiesError] = useState<string | null>(null);
  const [prioritiesSaved, setPrioritiesSaved] = useState(false);

  const [savingRoles, setSavingRoles] = useState(false);
  const [rolesError, setRolesError] = useState<string | null>(null);
  const [rolesSaved, setRolesSaved] = useState(false);

  // No synchronous setState before the first await — safe to call from the mount
  // effect; the retry button reuses it too.
  const load = useCallback(async () => {
    try {
      const [storedPriorities, storedRoles] = await Promise.all([
        api.tenants.getPriorities(),
        api.tenants.getRoles(),
      ]);
      setOrder(buildOrder(storedPriorities));
      setRoles(storedRoles);
      setLoadError(null);
    } catch (err) {
      setLoadError(
        err instanceof ApiError ? err.message : "Failed to load settings.",
      );
    }
  }, []);

  useEffect(() => {
    void (async () => {
      await load();
    })();
  }, [load]);

  // --- Priorities ---
  const move = (index: number, dir: -1 | 1) => {
    setOrder((prev) => {
      if (!prev) return prev;
      const target = index + dir;
      if (target < 0 || target >= prev.length) return prev;
      const next = [...prev];
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
    setPrioritiesSaved(false);
  };

  const savePriorities = async () => {
    if (!order) return;
    setPrioritiesError(null);
    setSavingPriorities(true);
    try {
      setOrder(buildOrder(await api.tenants.updatePriorities(order)));
      setPrioritiesSaved(true);
    } catch (err) {
      setPrioritiesError(
        err instanceof ApiError ? err.message : "Failed to save priorities.",
      );
    } finally {
      setSavingPriorities(false);
    }
  };

  // --- Roles ---
  const addRole = () => {
    const r = newRole.trim();
    if (!r) return;
    setRoles((prev) => {
      const cur = prev ?? [];
      if (cur.some((x) => x.toLowerCase() === r.toLowerCase())) return cur;
      return [...cur, r];
    });
    setNewRole("");
    setRolesSaved(false);
  };

  const removeRole = (role: string) => {
    setRoles((prev) => (prev ? prev.filter((r) => r !== role) : prev));
    setRolesSaved(false);
  };

  const saveRoles = async () => {
    if (!roles) return;
    if (roles.length === 0) {
      setRolesError("Add at least one role.");
      return;
    }
    setRolesError(null);
    setSavingRoles(true);
    try {
      setRoles(await api.tenants.updateRoles(roles));
      setRolesSaved(true);
    } catch (err) {
      setRolesError(
        err instanceof ApiError ? err.message : "Failed to save roles.",
      );
    } finally {
      setSavingRoles(false);
    }
  };

  return (
    <div className="space-y-10">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Settings</h1>
        <p className="mt-1 text-sm text-black/50 dark:text-white/50">
          Configure how the scheduling agent makes decisions for your team.
        </p>
      </div>

      {loadError && (
        <div className="max-w-xl rounded-lg border border-red-600/30 bg-red-600/5 px-4 py-8 text-center">
          <p className="text-sm text-red-700 dark:text-red-400">{loadError}</p>
          <button
            onClick={() => void load()}
            className="mt-2 text-sm font-medium underline"
          >
            Retry
          </button>
        </div>
      )}

      {/* Optimization Priorities */}
      <section className="max-w-xl space-y-3">
        <div>
          <h2 className="text-base font-semibold">Optimization Priorities</h2>
          <p className="mt-1 text-sm text-black/50 dark:text-white/50">
            The agent applies these in order when generating a schedule — #1 is
            the most important. Reorder them to match what your business values.
          </p>
        </div>

        {loadError ? null : !order ? (
          <ListSkeleton />
        ) : (
          <>
            <ol className="space-y-2">
              {order.map((p, i) => (
                <li
                  key={p}
                  className="flex items-center gap-3 rounded-md border border-black/10 px-3 py-2.5 dark:border-white/15"
                >
                  <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-black/5 text-xs font-semibold dark:bg-white/10">
                    {i + 1}
                  </span>
                  <span className="flex-1 text-sm">{LABELS[p]}</span>
                  <div className="flex items-center gap-1">
                    <ArrowButton
                      dir="up"
                      disabled={i === 0}
                      onClick={() => move(i, -1)}
                    />
                    <ArrowButton
                      dir="down"
                      disabled={i === order.length - 1}
                      onClick={() => move(i, 1)}
                    />
                  </div>
                </li>
              ))}
            </ol>

            <div className="flex items-center gap-3 pt-1">
              <PrimaryButton onClick={savePriorities} disabled={savingPriorities}>
                {savingPriorities ? "Saving…" : "Save"}
              </PrimaryButton>
              {prioritiesSaved && (
                <span className="text-sm text-green-700 dark:text-green-400">
                  Saved.
                </span>
              )}
              {prioritiesError && (
                <span className="text-sm text-red-600 dark:text-red-400">
                  {prioritiesError}
                </span>
              )}
            </div>
          </>
        )}
      </section>

      {/* Roles */}
      <section className="max-w-xl space-y-3">
        <div>
          <h2 className="text-base font-semibold">Roles</h2>
          <p className="mt-1 text-sm text-black/50 dark:text-white/50">
            Define the role names your business uses. These become the role
            options when creating shifts and employees.
          </p>
        </div>

        {loadError ? null : !roles ? (
          <ListSkeleton />
        ) : (
          <>
            {roles.length === 0 ? (
              <p className="text-sm text-black/50 dark:text-white/50">
                No roles yet — add one below.
              </p>
            ) : (
              <ul className="space-y-2">
                {roles.map((role) => (
                  <li
                    key={role}
                    className="flex items-center gap-3 rounded-md border border-black/10 px-3 py-2.5 dark:border-white/15"
                  >
                    <span className="flex-1 text-sm capitalize">{role}</span>
                    <button
                      type="button"
                      aria-label={`Remove ${role}`}
                      onClick={() => removeRole(role)}
                      disabled={roles.length === 1}
                      title={
                        roles.length === 1
                          ? "At least one role is required"
                          : undefined
                      }
                      className="flex h-7 w-7 items-center justify-center rounded-md border border-black/15 text-black/50 transition-colors hover:bg-black/5 hover:text-foreground disabled:opacity-30 dark:border-white/20 dark:text-white/50 dark:hover:bg-white/10"
                    >
                      <svg
                        width="14"
                        height="14"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                      >
                        <path d="M18 6 6 18M6 6l12 12" />
                      </svg>
                    </button>
                  </li>
                ))}
              </ul>
            )}

            <div className="flex items-center gap-2">
              <TextInput
                aria-label="New role"
                placeholder="e.g. barista"
                value={newRole}
                onChange={(e) => setNewRole(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    addRole();
                  }
                }}
              />
              <SecondaryButton type="button" onClick={addRole}>
                Add Role
              </SecondaryButton>
            </div>

            <div className="flex items-center gap-3 pt-1">
              <PrimaryButton onClick={saveRoles} disabled={savingRoles}>
                {savingRoles ? "Saving…" : "Save"}
              </PrimaryButton>
              {rolesSaved && (
                <span className="text-sm text-green-700 dark:text-green-400">
                  Saved.
                </span>
              )}
              {rolesError && (
                <span className="text-sm text-red-600 dark:text-red-400">
                  {rolesError}
                </span>
              )}
            </div>
          </>
        )}
      </section>
    </div>
  );
}

function ArrowButton({
  dir,
  disabled,
  onClick,
}: {
  dir: "up" | "down";
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-label={dir === "up" ? "Move up" : "Move down"}
      onClick={onClick}
      disabled={disabled}
      className="flex h-7 w-7 items-center justify-center rounded-md border border-black/15 text-black/60 transition-colors hover:bg-black/5 hover:text-foreground disabled:opacity-30 dark:border-white/20 dark:text-white/60 dark:hover:bg-white/10"
    >
      <svg
        width="14"
        height="14"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {dir === "up" ? <path d="M18 15l-6-6-6 6" /> : <path d="M6 9l6 6 6-6" />}
      </svg>
    </button>
  );
}

function ListSkeleton() {
  return (
    <div className="space-y-2">
      {Array.from({ length: 4 }).map((_, i) => (
        <div
          key={i}
          className="h-12 animate-pulse rounded-md bg-black/5 dark:bg-white/10"
        />
      ))}
    </div>
  );
}
