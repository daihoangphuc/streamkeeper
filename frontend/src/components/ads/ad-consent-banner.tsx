import { Link } from "@tanstack/react-router";
import { ShieldCheck } from "lucide-react";

import { Button } from "@/components/ui/button";
import { setAdConsent, useAdConsent } from "@/lib/ad-consent";
import { useT } from "@/lib/i18n";
import { useAdsConfig } from "@/lib/use-ads-config";

/**
 * Non-blocking EU/GDPR ad preference bar.
 *
 * Appears ONLY when a cookie-based ad provider is configured and the visitor
 * has not yet chosen between cookie-free contextual ads and standard ad cookies.
 * Uses equal-weight actions (no dark patterns).
 */
export function AdConsentBanner({ hidden = false }: { hidden?: boolean }) {
  const tr = useT();
  const adsConfig = useAdsConfig();
  const consent = useAdConsent();

  if (hidden || !adsConfig?.enabled || !adsConfig.hasCookieProviders || consent !== "unset") {
    return null;
  }

  return (
    <div
      role="region"
      aria-label={tr("ads.consentTitle")}
      className="fixed inset-x-0 bottom-0 z-40 border-t border-border bg-background/95 px-4 py-3 shadow-lg backdrop-blur sm:px-6"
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
            .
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
        </div>
      </div>
    </div>
  );
}
