import { Link } from "@tanstack/react-router";
import { ShieldCheck, X } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  closeAdPreferences,
  setAdConsent,
  useAdConsent,
  useAdPreferencesOpen,
} from "@/lib/ad-consent";
import { useT } from "@/lib/i18n";
import { useAdsConfig } from "@/lib/use-ads-config";

/**
 * Geo-aware GDPR / CCPA ad preference bar.
 *
 * - For EEA/UK/CH visitors (`adsConfig.requiresConsent !== false`), appears automatically
 *   until the visitor chooses between cookie-free contextual ads and standard ad cookies.
 * - For non-EEA visitors (`adsConfig.requiresConsent === false`), stays hidden by default
 *   so impressions load immediately, and opens on-demand whenever the visitor clicks
 *   "Ad preferences" in the footer (CCPA-compliant opt-out).
 * - Uses equal-weight actions (no dark patterns).
 */
export function AdConsentBanner({ hidden = false }: { hidden?: boolean }) {
  const tr = useT();
  const adsConfig = useAdsConfig();
  const consent = useAdConsent();
  const manuallyOpened = useAdPreferencesOpen();

  if (hidden || !adsConfig?.enabled || !adsConfig.hasCookieProviders) {
    return null;
  }

  const autoPromptForGdpr = adsConfig.requiresConsent !== false && consent === "unset";
  if (!manuallyOpened && !autoPromptForGdpr) {
    return null;
  }

  return (
    <div
      role="region"
      aria-label={tr("ads.consentTitle")}
      className="panel-glass fixed inset-x-3 bottom-[calc(94px+env(safe-area-inset-bottom))] z-40 rounded-2xl border border-border-hover px-4 py-3 shadow-xl md:inset-x-0 md:bottom-0 md:rounded-none md:border-x-0 md:border-b-0 sm:px-6"
    >
      <div className="mx-auto flex w-full max-w-7xl flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 items-start gap-2.5 text-xs text-muted-foreground">
          <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
          <p className="leading-relaxed">
            <span className="font-semibold text-foreground">{tr("ads.consentTitle")}</span>{" "}
            {tr("ads.consentDesc")}{" "}
            <Link
              to="/privacy"
              className="font-medium text-primary underline underline-offset-2 hover:opacity-80"
            >
              {tr("nav.privacyPolicy")}
            </Link>
            {tr("common.sentenceEnd")}
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => setAdConsent("contextual")}
          >
            {tr("ads.consentContextualBtn")}
          </Button>
          <Button type="button" size="sm" onClick={() => setAdConsent("all")}>
            {tr("ads.consentAcceptBtn")}
          </Button>
          {manuallyOpened ? (
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="h-8 w-8"
              aria-label={tr("common.close")}
              onClick={closeAdPreferences}
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
