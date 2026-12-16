import { ExternalLink, RefreshCw, ShieldAlert, Sparkles } from "lucide-react";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import { Button } from "@/components/ui/button";
import { useAdConsent } from "@/lib/ad-consent";
import { markAdblockDetected } from "@/lib/adblock-state";
import {
  type AdPlacement,
  type PublicAdSponsorConfig,
  isTrustedAdFrameMessage,
  isVerifiedCrossOriginSafeFrame,
  resolveAdRenderPlan,
} from "@/lib/ads-config";
import { useT } from "@/lib/i18n";
import { themeStore } from "@/lib/theme";
import { useAdsConfig } from "@/lib/use-ads-config";
import { cn } from "@/lib/utils";

const SAME_ORIGIN_SANDBOX = "allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms";
const CROSS_ORIGIN_SAFEFRAME_SANDBOX =
  "allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-forms";
const AD_FRAME_CONNECT_TIMEOUT_MS = 4500;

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

function SponsorCard({
  sponsor,
  containerRef,
  className,
}: {
  sponsor: PublicAdSponsorConfig;
  containerRef: React.RefObject<HTMLElement | null>;
  className?: string;
}) {
  const tr = useT();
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
          <span>{sponsor.cta || tr("ads.sponsorDefaultCta")}</span>
          <ExternalLink className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        </a>
      </div>
    </aside>
  );
}

export interface AdSlotProps {
  placement: AdPlacement;
  /** Hide ads automatically for privileged admin views unless previewing user UI. */
  hidden?: boolean;
  /** Mount iframe immediately without waiting for viewport intersection (for dialogs/above-the-fold). */
  eager?: boolean;
  className?: string;
}

/**
 * CSP-safe, zero-CLS, theme-matched advertisement container with zero-false-positive
 * AdBlock recovery.
 *
 * - Reserves exact creative height upfront with CSS containment (`contain: layout style paint`).
 * - Syncs active `color-scheme` (`dark` / `light`) onto both the `<iframe>` and `/bff/ad-frame`
 *   so browsers never paint a stark white canvas behind transparent dark-mode ad frames.
 * - Enforces strict sandbox separation:
 *   - Same-origin `/bff/ad-frame`: opaque origin (`SAME_ORIGIN_SANDBOX`, NO `allow-same-origin`).
 *   - Verified cross-origin IAB SafeFrame (`ADS_FRAME_ORIGIN`): grants `allow-same-origin` ONLY
 *     after `isVerifiedCrossOriginSafeFrame()` proves strict origin separation from the app.
 *   - Never grants `allow-top-navigation` in any mode.
 * - Listens exclusively to verified `sk-ad-status` messages from its own iframe; when a client
 *   ad blocker blocks the network script, cleanly swaps to the first-party sponsor card (if set)
 *   or a polite inline recovery card.
 */
export function AdSlot({ placement, hidden = false, eager = false, className }: AdSlotProps) {
  const tr = useT();
  const adsConfig = useAdsConfig();
  const consent = useAdConsent();
  const theme = useSyncExternalStore(
    themeStore.subscribe,
    themeStore.getSnapshot,
    themeStore.getServerSnapshot,
  );
  const isMobile = useIsCompactViewport();

  const plan = useMemo(
    () =>
      hidden
        ? ({ kind: "none" } as const)
        : resolveAdRenderPlan(placement, adsConfig, consent, isMobile, theme),
    [hidden, placement, adsConfig, consent, isMobile, theme],
  );

  const containerRef = useRef<HTMLElement | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [visible, setVisible] = useState<boolean>(eager);
  const [readySrc, setReadySrc] = useState<string | null>(null);
  const [blockedSrc, setBlockedSrc] = useState<string | null>(null);

  const planSrc = plan.kind === "iframe" ? plan.src : null;
  const planProvider = plan.kind === "iframe" ? plan.provider : null;
  const currentOrigin = typeof window !== "undefined" ? window.location.origin : "";
  const useSafeFrameSandbox =
    plan.kind === "iframe" &&
    Boolean(plan.crossOriginSafeFrame) &&
    isVerifiedCrossOriginSafeFrame(plan.src, adsConfig?.frameOrigin, currentOrigin);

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

  useEffect(() => {
    if (!visible || planProvider !== "adsterra" || !planSrc || typeof window === "undefined") {
      return;
    }
    let receivedHandshake = false;
    const timeoutId = window.setTimeout(() => {
      if (!receivedHandshake) {
        // SafeFrame failed to connect (e.g. blocked by ad blocker, DNS filter, or X-Frame-Options):
        // swap cleanly to sponsor/recovery UI instead of exposing a broken white browser error page.
        setBlockedSrc(planSrc);
        markAdblockDetected();
      }
    }, AD_FRAME_CONNECT_TIMEOUT_MS);

    const expectedSafeFrameOrigin = useSafeFrameSandbox ? adsConfig?.frameOrigin : undefined;
    const handleMessage = (event: MessageEvent) => {
      if (useSafeFrameSandbox) {
        if (!expectedSafeFrameOrigin || event.origin !== expectedSafeFrameOrigin) {
          return;
        }
      } else if (event.origin !== "null" && event.origin !== currentOrigin) {
        return;
      }
      if (
        !isTrustedAdFrameMessage(
          event,
          iframeRef.current?.contentWindow,
          adsConfig?.frameOrigin,
          currentOrigin,
          useSafeFrameSandbox,
        )
      ) {
        return;
      }
      const data = event.data as { type?: unknown; status?: unknown } | null;
      if (!data || typeof data !== "object" || data.type !== "sk-ad-status") {
        return;
      }
      if (data.status === "frame_ready") {
        receivedHandshake = true;
        window.clearTimeout(timeoutId);
        setReadySrc(planSrc);
      } else if (data.status === "blocked") {
        receivedHandshake = true;
        window.clearTimeout(timeoutId);
        setBlockedSrc(planSrc);
        markAdblockDetected();
      } else if (data.status === "loaded") {
        receivedHandshake = true;
        window.clearTimeout(timeoutId);
        setReadySrc(planSrc);
        setBlockedSrc((prev) => (prev === planSrc ? null : prev));
      }
    };
    window.addEventListener("message", handleMessage);
    return () => {
      window.clearTimeout(timeoutId);
      window.removeEventListener("message", handleMessage);
    };
  }, [visible, planProvider, planSrc, adsConfig?.frameOrigin, currentOrigin, useSafeFrameSandbox]);

  if (plan.kind === "none") {
    return null;
  }

  if (plan.kind === "sponsor") {
    return <SponsorCard sponsor={plan.sponsor} containerRef={containerRef} className={className} />;
  }

  const isBlocked = blockedSrc !== null && blockedSrc === plan.src;
  if (isBlocked) {
    if (adsConfig?.sponsor) {
      return (
        <SponsorCard
          sponsor={adsConfig.sponsor}
          containerRef={containerRef}
          className={className}
        />
      );
    }
    return (
      <aside
        ref={containerRef}
        aria-label={tr("ads.adblockTitle")}
        style={{ contain: "layout style paint" }}
        className={cn(
          "rounded-xl border border-warn/30 bg-surface/60 px-4 py-3 text-card-foreground",
          className,
        )}
      >
        <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-center">
          <div className="flex min-w-0 items-start gap-2.5">
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-warn" aria-hidden="true" />
            <div className="min-w-0 space-y-0.5">
              <div className="text-xs font-semibold text-foreground">{tr("ads.adblockTitle")}</div>
              <p className="text-xs leading-relaxed text-muted-foreground">
                {tr("ads.adblockInlineDesc")}
              </p>
            </div>
          </div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="shrink-0 gap-1.5"
            onClick={() => window.location.reload()}
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{tr("ads.adblockReloadBtn")}</span>
          </Button>
        </div>
      </aside>
    );
  }

  const sandboxAttr = useSafeFrameSandbox ? CROSS_ORIGIN_SAFEFRAME_SANDBOX : SAME_ORIGIN_SANDBOX;
  const isFrameRevealed = plan.provider !== "adsterra" || readySrc === plan.src;

  return (
    <aside
      ref={containerRef}
      aria-label={tr("ads.sponsoredLabel")}
      style={{ contain: "layout style paint" }}
      className={cn(
        "flex flex-col items-center justify-center rounded-2xl border border-border-subtle bg-surface/60 px-3 py-2.5",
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
        className="relative flex w-full items-center justify-center overflow-hidden rounded-lg"
        style={{ minHeight: `${plan.height}px` }}
      >
        {!visible || !isFrameRevealed ? (
          <div
            aria-hidden="true"
            className="sk-shimmer pointer-events-none absolute inset-0 m-auto rounded-lg bg-surface-2/60"
            style={{
              width: plan.responsive ? "100%" : `min(100%, ${plan.width}px)`,
              height: `${plan.height}px`,
            }}
          />
        ) : null}
        {visible ? (
          <iframe
            ref={iframeRef}
            key={plan.src}
            src={plan.src}
            title={tr("ads.frameTitle")}
            width={plan.responsive ? "100%" : plan.width}
            height={plan.height}
            loading={eager ? "eager" : "lazy"}
            referrerPolicy="origin"
            sandbox={sandboxAttr}
            onError={() => {
              if (plan.provider === "adsterra") {
                setBlockedSrc(plan.src);
                markAdblockDetected();
              }
            }}
            className={cn(
              "max-w-full border-0 bg-transparent transition-opacity duration-200",
              isFrameRevealed ? "opacity-100" : "opacity-0",
            )}
            style={{
              width: plan.responsive ? "100%" : `${plan.width}px`,
              height: `${plan.height}px`,
              colorScheme: theme,
            }}
          />
        ) : null}
      </div>
    </aside>
  );
}
