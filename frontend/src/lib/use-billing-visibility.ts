import { type BillingMode, useBffSelector } from "@/lib/bff-auth";
import { readUiBootHint } from "@/lib/ui-boot-hint";
import { useCurrentUser } from "@/lib/use-current-user";
import { usePublicAuthState } from "@/lib/use-public-auth";

function parseBuildTimeBillingMode(): BillingMode {
  const raw = (import.meta.env.VITE_BILLING_MODE ?? "").trim().toLowerCase();
  if (raw === "enabled" || raw === "beta" || raw === "hidden") {
    return raw;
  }
  return "hidden";
}

const BUILD_TIME_BILLING_MODE: BillingMode = parseBuildTimeBillingMode();

export interface BillingVisibilityState {
  /** True when user-facing pricing links, upgrade prompts, and checkout should be shown. */
  billingVisible: boolean;
  /** True when the current visitor may open /pricing (public/beta enabled, or Admin preview). */
  canAccessPricingPage: boolean;
  /** True when an Admin is previewing /pricing while billing is hidden from regular users. */
  isAdminPreview: boolean;
  /** Effective rollout mode resolved from backend/edge/build defaults. */
  billingMode: BillingMode;
  /** True once auth/role state is resolved enough to decide whether to redirect away from /pricing. */
  visibilityResolved: boolean;
}

/**
 * Resolves progressive monetization visibility without causing a flash of pricing UI.
 *
 * - Default mode is "hidden" so guests never flash pricing links before runtime config loads.
 * - Authenticated users receive authoritative server-side `billing_enabled` from `/api/v1/users/me`
 *   (supporting per-email beta rollout via `BILLING_MODE=beta` + `BILLING_BETA_EMAILS`).
 * - Admins can always preview `/pricing` even when hidden from regular users.
 */
export function useBillingVisibility(): BillingVisibilityState {
  const isAuthenticated = usePublicAuthState();
  const bootHint = readUiBootHint();
  const bffChecked = useBffSelector((s) => s.checked);
  const edgeBillingMode = useBffSelector((s) => s.billingMode);
  const bffPendingWithHint = useBffSelector((s) => Boolean(bootHint?.authenticated) && !s.checked);
  const effectiveAuthed = isAuthenticated || bffPendingWithHint;

  const currentUser = useCurrentUser({ enabled: effectiveAuthed });
  const publicMode: BillingMode = edgeBillingMode ?? BUILD_TIME_BILLING_MODE;
  const billingMode: BillingMode = currentUser.user ? currentUser.billingMode : publicMode;

  const billingVisible = effectiveAuthed
    ? currentUser.user
      ? currentUser.billingEnabled
      : typeof bootHint?.billingEnabled === "boolean"
        ? bootHint.billingEnabled
        : publicMode === "enabled"
    : publicMode === "enabled";

  const isAdmin = effectiveAuthed && currentUser.isAdmin;
  const canAccessPricingPage = billingVisible || isAdmin;
  const isAdminPreview = !billingVisible && isAdmin;

  const userSettled =
    !effectiveAuthed || Boolean(currentUser.user) || currentUser.isError || !currentUser.isLoading;
  const visibilityResolved = bffChecked && userSettled;

  return {
    billingVisible,
    canAccessPricingPage,
    isAdminPreview,
    billingMode,
    visibilityResolved,
  };
}
