import { Link } from "@tanstack/react-router";
import { ArrowUp, Check, ChevronUp, Link2, List, type LucideIcon } from "lucide-react";
import { Suspense, lazy, type MouseEvent, useEffect, useMemo, useRef, useState } from "react";

import { MobileCurvedSheet } from "@/components/mobile-curved-sheet";
import { PublicPageShell } from "@/components/public-page-shell";
import { Button } from "@/components/ui/button";
import { useT } from "@/lib/i18n";
import { useBillingVisibility } from "@/lib/use-billing-visibility";
import { cn } from "@/lib/utils";

import { useLegalScrollSpy } from "./use-legal-scroll-spy";

const LazyLegalTocSheet = lazy(() => import("./legal-toc-sheet"));

export interface LegalHighlight {
  icon: LucideIcon;
  title: string;
  desc: string;
}

export interface LegalSection {
  id: string;
  icon: LucideIcon;
  shortTitle: string;
  title: string;
  paragraphs: readonly string[];
  bullets?: readonly string[];
}

export interface LegalDocumentPageProps {
  docId: "privacy" | "terms";
  title: string;
  lead: string;
  highlights: readonly LegalHighlight[];
  sections: readonly LegalSection[];
  relatedTitle: string;
  relatedDesc: string;
}

function isModifiedClick(e: MouseEvent<HTMLAnchorElement>): boolean {
  return e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0;
}

function formatIndex(index: number): string {
  return String(index + 1).padStart(2, "0");
}

export function LegalDocumentPage({
  docId,
  title,
  lead,
  highlights,
  sections,
  relatedTitle,
  relatedDesc,
}: LegalDocumentPageProps) {
  const tr = useT();
  const { billingVisible } = useBillingVisibility();

  const outlineRef = useRef<HTMLElement | null>(null);
  const desktopNavRef = useRef<HTMLElement | null>(null);
  const desktopProgressRef = useRef<HTMLDivElement | null>(null);
  const mobileProgressRef = useRef<HTMLDivElement | null>(null);
  const pendingSheetActionRef = useRef<{ type: "section"; id: string } | { type: "top" } | null>(
    null,
  );
  const copyTimerRef = useRef<number | null>(null);

  const [sheetOpen, setSheetOpen] = useState(false);
  const [sheetMounted, setSheetMounted] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const sectionIds = useMemo(() => sections.map((sec) => sec.id), [sections]);

  const { activeId, showFloatingDock, showBackToTop, jumpToSection, scrollToTop } =
    useLegalScrollSpy({
      sectionIds,
      outlineRef,
      desktopProgressRef,
      mobileProgressRef,
    });

  const activeIndex = Math.max(
    0,
    sections.findIndex((sec) => sec.id === activeId),
  );
  const activeSection = sections[activeIndex] ?? sections[0];
  const activeNumber = formatIndex(activeIndex);
  const totalNumber = formatIndex(Math.max(0, sections.length - 1));

  const siblingTo = docId === "privacy" ? "/terms" : "/privacy";
  const siblingLabel = docId === "privacy" ? tr("nav.termsOfService") : tr("nav.privacyPolicy");
  const siblingShortLabel = docId === "privacy" ? tr("nav.terms") : tr("nav.privacy");

  useEffect(() => {
    const nav = desktopNavRef.current;
    if (!nav || activeId === sections[0]?.id) return;

    const frameId = window.requestAnimationFrame(() => {
      if (nav.offsetParent === null) return;
      const activeLink = Array.from(nav.querySelectorAll<HTMLElement>("[data-toc-id]")).find(
        (node) => node.dataset.tocId === activeId,
      );
      if (!activeLink) return;

      const navRect = nav.getBoundingClientRect();
      const linkRect = activeLink.getBoundingClientRect();
      const padding = 14;
      if (linkRect.top < navRect.top + padding) {
        nav.scrollTop -= navRect.top + padding - linkRect.top;
      } else if (linkRect.bottom > navRect.bottom - padding) {
        nav.scrollTop += linkRect.bottom - (navRect.bottom - padding);
      }
    });
    return () => window.cancelAnimationFrame(frameId);
  }, [activeId, sections]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  function handleAnchorClick(e: MouseEvent<HTMLAnchorElement>, id: string) {
    if (isModifiedClick(e)) return;
    e.preventDefault();
    jumpToSection(id);
  }

  function handleSheetAnchorClick(e: MouseEvent<HTMLAnchorElement>, id: string) {
    if (isModifiedClick(e)) {
      setSheetOpen(false);
      return;
    }
    e.preventDefault();
    pendingSheetActionRef.current = { type: "section", id };
    setSheetOpen(false);
  }

  async function handleCopySectionLink(id: string) {
    if (typeof window === "undefined") return;
    const url = `${window.location.origin}${window.location.pathname}#${id}`;
    try {
      await navigator.clipboard.writeText(url);
      setCopiedId(id);
      void import("sonner").then(({ toast }) => {
        toast.success(tr("legal.linkCopied"));
      });
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedId((prev) => (prev === id ? null : prev));
      }, 1800);
    } catch {
      void import("sonner").then(({ toast }) => {
        toast.error(tr("legal.copyFailed"));
      });
    }
  }

  return (
    <PublicPageShell>
      <div className="space-y-8 pb-24 lg:pb-0">
        {/* Document header band */}
        <section className="space-y-6 border-b border-border-subtle pb-7">
          <div className="space-y-3">
            {/* Quick sibling legal document switcher */}
            <nav
              aria-label={tr("legal.documentsNav")}
              className="inline-flex w-fit flex-wrap items-center gap-1 rounded-xl border border-border-subtle bg-surface-2/85 p-1 shadow-(--shadow-control) print:hidden"
            >
              <Link
                to="/privacy"
                aria-current={docId === "privacy" ? "page" : undefined}
                className={cn(
                  "inline-flex min-h-9 items-center rounded-[11px] px-3.5 py-1 text-xs font-semibold transition-colors sm:min-h-8",
                  docId === "privacy"
                    ? "bg-primary-fill text-primary-fill-foreground shadow-(--shadow-primary)"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {tr("nav.privacyPolicy")}
              </Link>
              <Link
                to="/terms"
                aria-current={docId === "terms" ? "page" : undefined}
                className={cn(
                  "inline-flex min-h-9 items-center rounded-[11px] px-3.5 py-1 text-xs font-semibold transition-colors sm:min-h-8",
                  docId === "terms"
                    ? "bg-primary-fill text-primary-fill-foreground shadow-(--shadow-primary)"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {tr("nav.termsOfService")}
              </Link>
            </nav>

            <div className="space-y-2">
              <h1 className="font-display text-balance text-2xl font-bold tracking-[-0.025em] text-foreground sm:text-3xl lg:text-4xl">
                {title}
              </h1>
              <p className="max-w-[64ch] text-sm leading-relaxed text-muted-foreground sm:text-base">
                {lead}
              </p>
            </div>
          </div>

          {/* 3 compact highlight takeaways */}
          <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-3">
            {highlights.map((item, idx) => {
              const Icon = item.icon;
              return (
                <div
                  key={item.title}
                  className="panel p-4 transition-colors hover:border-border-hover"
                >
                  <div className="flex items-center gap-2.5">
                    <span
                      className={cn(
                        "grid h-8 w-8 shrink-0 place-items-center rounded-lg border",
                        idx === 1
                          ? "border-cobalt-border bg-cobalt-soft text-cobalt-text"
                          : "border-coral-border bg-coral-soft text-coral-text",
                      )}
                    >
                      <Icon className="h-4 w-4" aria-hidden="true" />
                    </span>
                    <h2 className="font-display text-sm font-bold tracking-[-0.015em] text-foreground">
                      {item.title}
                    </h2>
                  </div>
                  <p className="mt-2 text-xs leading-relaxed text-muted-foreground">{item.desc}</p>
                </div>
              );
            })}
          </div>
        </section>

        <MobileCurvedSheet className="space-y-6">
          {/* Mobile / Tablet inline quick outline */}
          <section
            ref={outlineRef}
            aria-label={tr("legal.quickOutline")}
            className="panel p-4 lg:hidden print:hidden"
          >
            <div>
              <span className="data-label">{tr("legal.quickOutline")}</span>
            </div>

            <nav
              aria-label={tr("legal.sectionLinksAria")}
              className="mt-3 grid grid-cols-1 gap-1.5 sm:grid-cols-2"
            >
              {sections.map((sec, idx) => {
                const isActive = activeId === sec.id;
                const num = formatIndex(idx);
                return (
                  <a
                    key={sec.id}
                    href={`#${sec.id}`}
                    aria-current={isActive ? "location" : undefined}
                    onClick={(e) => handleAnchorClick(e, sec.id)}
                    className={cn(
                      "flex min-h-11 items-center gap-2.5 rounded-md border px-3 py-2 text-xs font-medium transition-colors",
                      isActive
                        ? "border-primary/50 bg-primary/10 text-foreground"
                        : "border-border bg-background/60 text-muted-foreground hover:border-primary/40 hover:text-foreground",
                    )}
                  >
                    <span
                      className={cn(
                        "shrink-0 font-mono text-[11px] font-semibold tabular-nums",
                        isActive ? "text-primary" : "text-muted-foreground",
                      )}
                    >
                      {num}
                    </span>
                    <span className="min-w-0 flex-1 truncate">{sec.shortTitle}</span>
                  </a>
                );
              })}
            </nav>
          </section>

          {/* Main 2-column reading layout */}
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-[276px_minmax(0,1fr)] lg:items-start lg:gap-8">
            {/* Desktop sticky TOC rail */}
            <aside className="hidden lg:sticky lg:top-24 lg:block print:hidden">
              <div className="panel flex max-h-[calc(100dvh-7.5rem)] flex-col overflow-hidden">
                <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-4 py-3">
                  <span className="data-label">{tr("legal.contents")}</span>
                  <span className="font-mono text-[11px] font-semibold tabular-nums text-foreground">
                    <bdi dir="ltr">
                      {activeNumber} / {totalNumber}
                    </bdi>
                  </span>
                </div>

                {/* Scroll progress fill */}
                <div className="h-0.5 w-full shrink-0 bg-border/60" aria-hidden="true">
                  <div
                    ref={desktopProgressRef}
                    className="h-full w-full origin-left bg-primary-fill will-change-transform rtl:origin-right"
                    style={{ transform: "scaleX(0)" }}
                  />
                </div>

                <nav
                  ref={desktopNavRef}
                  aria-label={tr("legal.contentsNavAria")}
                  className="flex-1 overflow-y-auto px-3 py-3"
                >
                  <ol className="relative ms-1.5 space-y-0.5 border-s border-border">
                    {sections.map((sec, idx) => {
                      const isActive = activeId === sec.id;
                      const num = formatIndex(idx);
                      return (
                        <li key={sec.id}>
                          <a
                            href={`#${sec.id}`}
                            title={sec.title}
                            data-toc-id={sec.id}
                            aria-current={isActive ? "location" : undefined}
                            onClick={(e) => handleAnchorClick(e, sec.id)}
                            className={cn(
                              "relative flex items-start gap-2.5 rounded-e-lg py-2 ps-3.5 pe-2.5 text-xs transition-colors",
                              isActive
                                ? "bg-cobalt-soft font-semibold text-foreground"
                                : "font-medium text-muted-foreground hover:bg-surface-2/70 hover:text-foreground",
                            )}
                          >
                            <span
                              aria-hidden="true"
                              className={cn(
                                "absolute inset-y-1.5 -start-px w-0.5 rounded-full bg-primary-fill transition-opacity",
                                isActive ? "opacity-100" : "opacity-0",
                              )}
                            />
                            <span
                              className={cn(
                                "mt-px shrink-0 font-mono text-[11px] tabular-nums",
                                isActive ? "font-semibold text-primary" : "text-muted-foreground",
                              )}
                            >
                              {num}
                            </span>
                            <span className="min-w-0 leading-snug">{sec.shortTitle}</span>
                          </a>
                        </li>
                      );
                    })}
                  </ol>
                </nav>

                <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border bg-surface-2/40 px-3 py-2.5">
                  <button
                    type="button"
                    onClick={scrollToTop}
                    className={cn(
                      "inline-flex min-h-8 items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium transition-colors hover:bg-muted hover:text-foreground",
                      showBackToTop ? "text-foreground" : "text-muted-foreground",
                    )}
                  >
                    <ArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{tr("legal.backToTop")}</span>
                  </button>

                  <Link
                    to={siblingTo}
                    className="inline-flex min-h-8 items-center rounded-md px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                  >
                    {siblingShortLabel}
                  </Link>
                </div>
              </div>
            </aside>

            {/* Right reading stream */}
            <div className="min-w-0 space-y-6">
              <article className="panel divide-y divide-border overflow-hidden">
                {sections.map((sec, idx) => {
                  const Icon = sec.icon;
                  const isActive = activeId === sec.id;
                  const isCopied = copiedId === sec.id;
                  const num = formatIndex(idx);

                  return (
                    <section
                      key={sec.id}
                      id={sec.id}
                      aria-labelledby={`legal-heading-${sec.id}`}
                      className={cn(
                        "relative scroll-mt-32 p-5 transition-colors sm:p-7 lg:scroll-mt-24",
                        idx >= 2 && "cv-section",
                        isActive && "bg-surface-2/30",
                      )}
                    >
                      <span
                        aria-hidden="true"
                        className={cn(
                          "absolute inset-y-5 start-0 w-0.5 rounded-e-full bg-primary-fill transition-opacity",
                          isActive ? "opacity-100" : "opacity-0",
                        )}
                      />

                      <div className="flex items-start justify-between gap-3">
                        <div className="flex min-w-0 items-start gap-3">
                          <span
                            className={cn(
                              "mt-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-md transition-colors",
                              isActive
                                ? "bg-primary/15 text-primary"
                                : "bg-surface-2 text-muted-foreground",
                            )}
                          >
                            <Icon className="h-4 w-4" aria-hidden="true" />
                          </span>

                          <h2
                            id={`legal-heading-${sec.id}`}
                            className="flex min-w-0 flex-wrap items-baseline gap-x-2.5 gap-y-0.5 text-balance text-base font-bold tracking-tight text-foreground sm:text-lg"
                          >
                            <span
                              className={cn(
                                "font-mono text-xs font-semibold tabular-nums",
                                isActive ? "text-primary" : "text-muted-foreground",
                              )}
                            >
                              {num}
                            </span>
                            <span>{sec.title}</span>
                          </h2>
                        </div>

                        <button
                          type="button"
                          onClick={() => void handleCopySectionLink(sec.id)}
                          aria-label={tr("legal.copySectionLinkAria", { title: sec.title })}
                          title={tr("legal.copySectionLink")}
                          className="touch-44 grid h-8 w-8 shrink-0 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground print:hidden"
                        >
                          {isCopied ? (
                            <Check className="h-4 w-4 text-success" aria-hidden="true" />
                          ) : (
                            <Link2 className="h-4 w-4" aria-hidden="true" />
                          )}
                        </button>
                      </div>

                      <div className="mt-4 max-w-[68ch] space-y-3 text-sm leading-relaxed text-muted-foreground sm:ps-11">
                        {sec.paragraphs.map((paragraph) => (
                          <p key={paragraph}>{paragraph}</p>
                        ))}
                        {sec.bullets ? (
                          <ul className="list-disc space-y-2 ps-5 text-sm leading-relaxed text-muted-foreground">
                            {sec.bullets.map((bullet) => (
                              <li key={bullet}>{bullet}</li>
                            ))}
                          </ul>
                        ) : null}
                      </div>
                    </section>
                  );
                })}
              </article>

              {/* Related navigation callout */}
              <div className="panel flex flex-col items-start justify-between gap-4 bg-surface-2/50 p-5 sm:flex-row sm:items-center sm:p-6 print:hidden">
                <div>
                  <h2 className="text-sm font-semibold text-foreground">{relatedTitle}</h2>
                  <p className="mt-1 text-xs text-muted-foreground">{relatedDesc}</p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button type="button" variant="ghost" size="sm" onClick={scrollToTop}>
                    <ArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{tr("legal.backToTop")}</span>
                  </Button>
                  <Button asChild variant="outline" size="sm">
                    <Link to={siblingTo}>{siblingLabel}</Link>
                  </Button>
                  {billingVisible ? (
                    <Button asChild size="sm">
                      <Link to="/pricing">{tr("legal.viewPricing")}</Link>
                    </Button>
                  ) : null}
                </div>
              </div>
            </div>
          </div>
        </MobileCurvedSheet>
      </div>

      {/* Mobile / Tablet floating TOC dock — clears MobileCarouselNav cleanly on < 768px */}
      <div className="pointer-events-none fixed inset-x-0 bottom-[calc(98px+env(safe-area-inset-bottom))] z-30 px-4 md:bottom-4 lg:hidden print:hidden">
        <div
          aria-hidden={!showFloatingDock}
          className={cn(
            "relative mx-auto flex max-w-md items-center gap-1 overflow-hidden rounded-2xl border border-border-hover bg-popover p-1.5 shadow-(--shadow-popover) backdrop-blur-xl transition-[transform,opacity] duration-200 ease-smooth",
            showFloatingDock
              ? "pointer-events-auto translate-y-0 opacity-100"
              : "pointer-events-none translate-y-4 opacity-0",
          )}
        >
          <button
            type="button"
            tabIndex={showFloatingDock ? undefined : -1}
            onClick={() => {
              setSheetMounted(true);
              setSheetOpen(true);
            }}
            aria-label={tr("legal.openContents")}
            className="flex min-h-10 min-w-0 flex-1 items-center gap-2.5 rounded-md px-2.5 py-1.5 text-start transition-colors hover:bg-muted"
          >
            <List className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
            <span className="shrink-0 rounded-sm bg-primary/15 px-1.5 py-0.5 font-mono text-[11px] font-semibold tabular-nums text-primary">
              <bdi dir="ltr">
                {activeNumber}/{totalNumber}
              </bdi>
            </span>
            <span className="min-w-0 flex-1 truncate text-xs font-semibold text-foreground">
              {activeSection?.shortTitle ?? title}
            </span>
            <ChevronUp className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          </button>

          <span className="h-6 w-px shrink-0 bg-border" aria-hidden="true" />

          <button
            type="button"
            tabIndex={showFloatingDock ? undefined : -1}
            onClick={scrollToTop}
            aria-label={tr("legal.backToTop")}
            title={tr("legal.backToTop")}
            className="grid h-10 w-10 shrink-0 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <ArrowUp className="h-4 w-4" aria-hidden="true" />
          </button>

          {/* Bottom scroll progress indicator */}
          <div
            className="pointer-events-none absolute inset-x-0 bottom-0 h-0.5 bg-border/40"
            aria-hidden="true"
          >
            <div
              ref={mobileProgressRef}
              className="h-full w-full origin-left bg-primary-fill will-change-transform rtl:origin-right"
              style={{ transform: "scaleX(0)" }}
            />
          </div>
        </div>
      </div>

      {/* Mobile / Tablet bottom sheet TOC (lazy-loaded on first open) */}
      {sheetMounted ? (
        <Suspense fallback={null}>
          <LazyLegalTocSheet
            open={sheetOpen}
            onOpenChange={setSheetOpen}
            title={title}
            sections={sections}
            activeId={activeId}
            siblingTo={siblingTo}
            siblingLabel={siblingLabel}
            pendingSheetActionRef={pendingSheetActionRef}
            onAnchorClick={handleSheetAnchorClick}
            onScrollToTop={scrollToTop}
            onJumpToSection={(id) => jumpToSection(id)}
          />
        </Suspense>
      ) : null}
    </PublicPageShell>
  );
}
