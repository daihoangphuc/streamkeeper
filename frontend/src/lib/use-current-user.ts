import { useQuery } from "@tanstack/react-query";
import { useAuth0 } from "@/lib/auth0";
import { apiRequest } from "@/lib/api-client";
import { qk } from "@/lib/queries";

export interface UserProfile {
  id: string;
  email: string;
  name: string | null;
  picture: string | null;
  role: string;
  is_admin?: boolean;
  auth_subject: string | null;
  auth_type: string;
  plan_tier?: string;
  configured_plan_tier?: string;
  is_plan_expired?: boolean;
  plan_expires_at?: string | null;
  max_targets?: number;
  targets_used?: number;
  can_export_mp4?: boolean;
}

export function useCurrentUser(options?: { enabled?: boolean }) {
  const enabled = options?.enabled ?? true;
  const { user } = useAuth0();
  const auth0UserEmail = user?.email;

  const query = useQuery({
    queryKey: qk.currentUser(),
    queryFn: async () => {
      const res = await apiRequest<UserProfile>("/api/v1/users/me", {
        suppressUnauthorizedRedirect: !enabled,
      });
      return res.data;
    },
    enabled,
    staleTime: 5 * 60 * 1000,
    retry: 1,
  });

  const email = (query.data?.email || auth0UserEmail || "").toLowerCase().trim();
  const role = (query.data?.role || "").toLowerCase().trim();
  const isAdmin = Boolean(query.data?.is_admin) || role === "admin" || role === "owner";

  const rawPlan = (query.data?.plan_tier || (isAdmin ? "unlimited" : "free")).toLowerCase().trim();
  const planTier =
    rawPlan === "pro" || rawPlan === "unlimited"
      ? rawPlan
      : ("free" as "free" | "pro" | "unlimited");
  const maxTargets =
    typeof query.data?.max_targets === "number"
      ? query.data.max_targets
      : isAdmin
        ? 0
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
    role,
    isAdmin,
    planTier,
    configuredPlanTier: query.data?.configured_plan_tier ?? planTier,
    isPlanExpired: Boolean(query.data?.is_plan_expired),
    planExpiresAt: query.data?.plan_expires_at ?? null,
    maxTargets,
    targetsUsed,
    canExportMp4,
  };
}
