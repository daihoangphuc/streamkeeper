import { ExternalLink, Sparkles } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { useAdConsent } from "@/lib/ad-consent";
import { type AdPlacement, resolveAdRenderPlan } from "@/lib/ads-config";
import { useT } from "@/lib/i18n";
import { useAdsConfig } from "@/lib/use-ads-config";
import { cn } from "@/lib/utils";

function useIsCompactViewport(): boolean {
  const [compact, setCompact] = useState<boolean>(() =>
    typeof window !== "undefined" ? window.matchMedia("(max-width: 767px)").matches : false,
  );

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(max-width: 767px)");
    const update = () => setCompact(mq.matches);
    update();
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, []);

  return compact;
}

export interface AdSlotProps {
  placement: AdPlacement;
  /** Hide ads automatically for privileged admin views unless previewing user UI. */
  hidden?: boolean;
  /** Mount iframe immediately without waiting for viewport intersection (for dialogs). */
  eager?: boolean;
  className?: string;
}

/**
 * CSP-safe, zero-CLS, privacy-respecting advertisement container.
 *
 * - Reserves exact creative height upfront with CSS containment (`contain: layout style paint`).
 * - Defers off-screen iframe mounting via IntersectionObserver so HLS playback and LCP stay unaffected.
 * - Embeds all third-party creatives inside an opaque-origin sandbox (`allow-scripts allow-popups
 *   allow-popups-to-escape-sandbox`, deliberately excluding `allow-same-origin` and `allow-top-navigation`).
 */
export function AdSlot({ placement, hidden = false, eager = false, className }: AdSlotProps) {
  const tr = useT();
  const adsConfig = useAdsConfig();
  const consent = useAdConsent();
  const isMobile = useIsCompactViewport();

  const plan = useMemo(
    () =>
      hidden
        ? ({ kind: "none" } as const)
        : resolveAdRenderPlan(placement, adsConfig, consent, isMobile),
    [hidden, placement, adsConfig, consent, isMobile],
  );

  const containerRef = useRef<HTMLElement | null>(null);
  const [visible, setVisible] = useState<boolean>(eager);

  useEffect(() => {
    if (eager || visible || plan.kind === "none") return;
    const el = containerRef.current;
    if (!el || typeof window === "undefined" || !("IntersectionObserver" in window)) {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: "200px 0px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [eager, visible, plan.kind]);

  if (plan.kind === "none") {
    return null;
  }

  if (plan.kind === "sponsor") {
    const { sponsor } = plan;
    return (
      <aside
        ref={containerRef}
        aria-label={tr("ads.sponsoredLabel")}
        style={{ contain: "layout style paint" }}
        className={cn(
          "rounded-xl border border-border bg-surface/70 px-4 py-3 text-card-foreground",
          className,
        )}
      >
        <div className="mb-1.5 flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1 rounded bg-surface-2 px-1.5 py-0.5 text-[10px] font-semibold text-muted-foreground">
            <Sparkles className="h-3 w-3 text-primary" aria-hidden="true" />
            {sponsor.badge || tr("ads.sponsoredLabel")}
          </span>
          <span className="text-[11px] text-muted-foreground">{tr("ads.keepsServiceFree")}</span>
        </div>
        <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-center">
          <div className="min-w-0 space-y-0.5">
            <div className="truncate text-sm font-semibold text-foreground">{sponsor.title}</div>
            {sponsor.desc ? (
              <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground">
                {sponsor.desc}
              </p>
            ) : null}
          </div>
          <a
            href={sponsor.url}
            target="_blank"
            rel="noopener noreferrer sponsored"
            className="inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-md border border-primary/40 bg-primary/10 px-3 text-xs font-semibold text-primary transition-colors hover:bg-primary/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span>{sponsor.cta}</span>
            <ExternalLink className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          </a>
        </div>
      </aside>
    );
  }

  return (
    <aside
      ref={containerRef}
      aria-label={tr("ads.sponsoredLabel")}
      style={{ contain: "layout style paint" }}
      className={cn(
        "flex flex-col items-center justify-center rounded-xl border border-border/80 bg-surface/50 px-3 py-2.5",
        className,
      )}
    >
      <div className="mb-1.5 flex w-full items-center justify-between gap-2 text-[10px] text-muted-foreground">
        <span className="rounded bg-surface-2 px-1.5 py-0.5 font-semibold">
          {tr("ads.sponsoredLabel")}
        </span>
        <span>{tr("ads.keepsServiceFree")}</span>
      </div>
      <div
        className="flex w-full items-center justify-center overflow-hidden"
        style={{ minHeight: `${plan.height}px` }}
      >
        {visible ? (
          <iframe
            key={plan.src}
            src={plan.src}
            title={tr("ads.frameTitle")}
            width={plan.width}
            height={plan.height}
            loading={eager ? "eager" : "lazy"}
            referrerPolicy="no-referrer"
            sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox"
            className="max-w-full border-0 bg-transparent"
            style={{ width: `${plan.width}px`, height: `${plan.height}px` }}
          />
        ) : (
          <div
            aria-hidden="true"
            className="rounded-md bg-surface-2/60"
            style={{ width: `min(100%, ${plan.width}px)`, height: `${plan.height}px` }}
          />
        )}
      </div>
    </aside>
  );
}
