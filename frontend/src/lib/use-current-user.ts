import { useQuery } from "@tanstack/react-query";
import { useEffect } from "react";
import { ApiError, apiRequest } from "@/lib/api-client";
import { type BillingMode, isBffChecked } from "@/lib/bff-auth";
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
  is_trial?: boolean;
  is_unlimited?: boolean;
  can_record?: boolean;
  trial_days_remaining?: number | null;
  plan_expires_at?: string | null;
  max_targets?: number;
  targets_used?: number;
  can_export_mp4?: boolean;
  billing_enabled?: boolean;
  billing_mode?: BillingMode | string;
  free_trial_enforced?: boolean;
  free_checkin_enabled?: boolean;
  can_renew_free?: boolean;
  free_checkin_days?: number;
  free_checkin_window_days?: number;
  next_free_checkin_at?: string | null;
  is_suspended?: boolean;
  suspended_reason?: string | null;
  privacy_consent_at?: string | null;
  privacy_policy_version?: string | null;
  current_privacy_policy_version?: string;
  requires_privacy_consent?: boolean;
}

function normalizeBillingMode(raw: unknown): BillingMode {
  if (typeof raw === "string") {
    const norm = raw.trim().toLowerCase();
    if (norm === "enabled" || norm === "beta" || norm === "hidden") return norm;
  }
  return "hidden";
}

export function useCurrentUser(options?: { enabled?: boolean }) {
  const enabled = options?.enabled ?? true;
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
    retry: (failureCount, error) => {
      if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
        return false;
      }
      return failureCount < 1;
    },
  });

  const hasLoaded = Boolean(query.data);
  const email = (query.data?.email || bootHint?.email || "").toLowerCase().trim();
  const name = query.data?.name?.trim() || bootHint?.name || null;
  const picture = query.data?.picture?.trim() || bootHint?.picture || null;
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
  const planTier = (
    rawPlan === "pro" || rawPlan === "studio" || rawPlan === "unlimited" || rawPlan === "expired"
      ? rawPlan
      : "free"
  ) as "free" | "pro" | "studio" | "unlimited" | "expired";

  const billingEnabled =
    typeof query.data?.billing_enabled === "boolean"
      ? query.data.billing_enabled
      : Boolean(bootHint?.billingEnabled);
  const billingMode = normalizeBillingMode(query.data?.billing_mode);
  const freeTrialEnforced =
    typeof query.data?.free_trial_enforced === "boolean" ? query.data.free_trial_enforced : true;
  const freeCheckinEnabled = Boolean(query.data?.free_checkin_enabled);
  const canRenewFree = Boolean(query.data?.can_renew_free);
  const freeCheckinDays =
    typeof query.data?.free_checkin_days === "number" && query.data.free_checkin_days > 0
      ? query.data.free_checkin_days
      : 7;
  const freeCheckinWindowDays =
    typeof query.data?.free_checkin_window_days === "number" &&
    query.data.free_checkin_window_days >= 0
      ? query.data.free_checkin_window_days
      : 3;
  const nextFreeCheckinAt = query.data?.next_free_checkin_at ?? null;

  useEffect(() => {
    if (!query.data) return;
    writeUiBootHint({
      authenticated: true,
      isAdmin,
      planTier,
      billingEnabled:
        typeof query.data.billing_enabled === "boolean" ? query.data.billing_enabled : false,
      email: (query.data.email || "").toLowerCase().trim() || undefined,
      name: query.data.name?.trim() || undefined,
      picture: query.data.picture?.trim() || undefined,
    });
  }, [query.data, isAdmin, planTier]);

  const isPlanExpired = Boolean(query.data?.is_plan_expired) || planTier === "expired";
  const isUnlimited =
    typeof query.data?.is_unlimited === "boolean"
      ? query.data.is_unlimited
      : isAdmin || (planTier === "unlimited" && !isPlanExpired);
  const canRecord =
    typeof query.data?.can_record === "boolean" ? query.data.can_record : isAdmin || !isPlanExpired;
  const isTrial =
    typeof query.data?.is_trial === "boolean"
      ? query.data.is_trial
      : freeTrialEnforced && !isAdmin && (query.data?.configured_plan_tier ?? planTier) === "free";
  const trialDaysRemaining =
    typeof query.data?.trial_days_remaining === "number" ? query.data.trial_days_remaining : null;

  const maxTargets =
    typeof query.data?.max_targets === "number"
      ? query.data.max_targets
      : isUnlimited
        ? 0
        : isPlanExpired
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
      : isAdmin ||
        (!isPlanExpired &&
          (!billingEnabled ||
            planTier === "pro" ||
            planTier === "studio" ||
            planTier === "unlimited"));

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
    isPlanExpired,
    isTrial,
    isUnlimited,
    canRecord,
    trialDaysRemaining,
    planExpiresAt: query.data?.plan_expires_at ?? null,
    maxTargets,
    targetsUsed,
    canExportMp4,
    billingEnabled,
    billingMode,
    freeTrialEnforced,
    freeCheckinEnabled,
    canRenewFree,
    freeCheckinDays,
    freeCheckinWindowDays,
    nextFreeCheckinAt,
    isSuspended: Boolean(query.data?.is_suspended),
    suspendedReason: query.data?.suspended_reason ?? null,
    privacyConsentAt: query.data?.privacy_consent_at ?? null,
    privacyPolicyVersion: query.data?.privacy_policy_version ?? null,
    currentPrivacyPolicyVersion: query.data?.current_privacy_policy_version ?? "2026-12-12",
    requiresPrivacyConsent: Boolean(query.data?.requires_privacy_consent),
  };
}
