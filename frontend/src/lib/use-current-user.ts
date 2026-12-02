import { useQuery } from "@tanstack/react-query";
import { useEffect } from "react";
import { useAuth0 } from "@/lib/auth0";
import { apiRequest } from "@/lib/api-client";
import { isBffChecked } from "@/lib/bff-auth";
import { qk } from "@/lib/queries";
import { readUiBootHint, writeUiBootHint } from "@/lib/ui-boot-hint";

export interface UserProfile {
  id: string;
  email: string;
  name: string | null;
  picture: string | null;
  role: string;
  is_admin?: boolean;
  is_env_admin?: boolean;
  auth_subject: string | null;
  auth_type: string;
  plan_tier?: string;
  configured_plan_tier?: string;
  is_plan_expired?: boolean;
  plan_expires_at?: string | null;
  max_targets?: number;
  targets_used?: number;
  can_export_mp4?: boolean;
  is_suspended?: boolean;
  suspended_reason?: string | null;
}

export function useCurrentUser(options?: { enabled?: boolean }) {
  const enabled = options?.enabled ?? true;
  const { user } = useAuth0();
  const auth0UserEmail = user?.email;
  const bootHint = readUiBootHint();

  const query = useQuery({
    queryKey: qk.currentUser(),
    queryFn: async () => {
      const res = await apiRequest<UserProfile>("/api/v1/users/me", {
        suppressUnauthorizedRedirect: !enabled || !isBffChecked(),
      });
      return res.data;
    },
    enabled,
    staleTime: 5 * 60 * 1000,
    retry: 1,
  });

  const hasLoaded = Boolean(query.data);
  const email = (query.data?.email || auth0UserEmail || bootHint?.email || "").toLowerCase().trim();
  const name = query.data?.name?.trim() || user?.name?.trim() || bootHint?.name || null;
  const picture = query.data?.picture?.trim() || user?.picture?.trim() || bootHint?.picture || null;
  const role = (query.data?.role || "").toLowerCase().trim();
  const isAdmin = hasLoaded
    ? Boolean(query.data?.is_admin) || role === "admin" || role === "owner"
    : Boolean(bootHint?.authenticated && bootHint.isAdmin);

  const rawPlan = (
    query.data?.plan_tier ||
    (hasLoaded
      ? isAdmin
        ? "unlimited"
        : "free"
      : (bootHint?.planTier ?? (isAdmin ? "unlimited" : "free")))
  )
    .toLowerCase()
    .trim();
  const planTier =
    rawPlan === "pro" || rawPlan === "studio" || rawPlan === "unlimited"
      ? rawPlan
      : ("free" as "free" | "pro" | "studio" | "unlimited");

  useEffect(() => {
    if (!query.data) return;
    writeUiBootHint({
      authenticated: true,
      isAdmin,
      planTier,
      email: (query.data.email || "").toLowerCase().trim() || undefined,
      name: query.data.name?.trim() || undefined,
      picture: query.data.picture?.trim() || undefined,
    });
  }, [query.data, isAdmin, planTier]);

  const maxTargets =
    typeof query.data?.max_targets === "number"
      ? query.data.max_targets
      : isAdmin
        ? 0
        : planTier === "studio"
          ? 35
          : planTier === "pro"
            ? 10
            : 2;
  const targetsUsed = typeof query.data?.targets_used === "number" ? query.data.targets_used : 0;
  const canExportMp4 =
    typeof query.data?.can_export_mp4 === "boolean"
      ? query.data.can_export_mp4
      : isAdmin || planTier !== "free";

  return {
    ...query,
    user: query.data,
    email,
    name,
    picture,
    role,
    isAdmin,
    isEnvAdmin: Boolean(query.data?.is_env_admin),
    planTier,
    configuredPlanTier: query.data?.configured_plan_tier ?? planTier,
    isPlanExpired: Boolean(query.data?.is_plan_expired),
    planExpiresAt: query.data?.plan_expires_at ?? null,
    maxTargets,
    targetsUsed,
    canExportMp4,
    isSuspended: Boolean(query.data?.is_suspended),
    suspendedReason: query.data?.suspended_reason ?? null,
  };
}
