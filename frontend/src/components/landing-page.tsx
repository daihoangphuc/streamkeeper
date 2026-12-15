import { Link } from "@tanstack/react-router";
import {
  ArrowRight,
  Check,
  ChevronDown,
  Cloud,
  Crown,
  Film,
  Globe,
  Lock,
  Smartphone,
} from "lucide-react";

import { AdSlot } from "@/components/ads/ad-slot";
import { LandingDemoVideo } from "@/components/landing-demo-video";
import { MobileCurvedSheet } from "@/components/mobile-curved-sheet";
import { PublicPageShell } from "@/components/public-page-shell";
import { Button } from "@/components/ui/button";
import { interpolate, setLang, useLang, useLocaleBundle } from "@/lib/i18n";
import { enLanding, LANDING_LOADERS } from "@/lib/i18n/landing/index";
import { SEO_LOCALE_ENTRIES, getSeoLocaleByLang } from "@/lib/seo-locales";
import { useBillingVisibility } from "@/lib/use-billing-visibility";
import { useCurrentUser } from "@/lib/use-current-user";
import { usePublicAuthState } from "@/lib/use-public-auth";
import { cn } from "@/lib/utils";

const PIPELINE_BADGE_CLASSES = [
  "border-coral-border bg-coral-soft text-coral-text",
  "border-warn/30 bg-warn/12 text-warn",
  "border-cobalt-border bg-cobalt-soft text-cobalt-text",
  "border-status-live-border bg-status-live-soft text-status-live-text",
] as const;

const STEP_NUMS = ["01", "02", "03"] as const;
const CAPABILITY_ICONS = [Film, Cloud, Lock, Smartphone] as const;

const PLAN_PRICES: Record<"free" | "pro" | "studio", { price: string; highlight: boolean }> = {
  free: { price: "$0", highlight: false },
  pro: { price: "$5.99", highlight: true },
  studio: { price: "$14.99", highlight: false },
};

/**
 * Splits a localized hero headline into a primary lead and a coral-emphasized
 * closing clause without mutating translated wording across any of the 11 locales.
 */
function splitHeroTitle(title: string): { lead: string; accent: string } {
  const commaDelimiters = [", ", "，", "、", "، "];
  for (const sep of commaDelimiters) {
    const idx = title.lastIndexOf(sep);
    if (idx > 6 && idx < title.length - sep.length - 3) {
      return {
        lead: title.slice(0, idx + sep.length),
        accent: title.slice(idx + sep.length),
      };
    }
  }
  const words = title.trim().split(/\s+/);
  if (words.length >= 4) {
    const cut = Math.max(2, words.length - 3);
    return {
      lead: `${words.slice(0, cut).join(" ")} `,
      accent: words.slice(cut).join(" "),
    };
  }
  return { lead: title, accent: "" };
}

export function LandingPage() {
  const lang = useLang();
  const seoLocale = getSeoLocaleByLang(lang);
  const copy = useLocaleBundle("landing", LANDING_LOADERS, enLanding);
  const isAuthenticated = usePublicAuthState();
  const { isAdmin } = useCurrentUser({ enabled: isAuthenticated });
  const { billingVisible } = useBillingVisibility();
  const workspaceTo = isAdmin ? "/dashboard" : "/targets";
  const workspaceLabel = isAdmin ? copy.workspaceAdmin : copy.workspaceUser;

  const headline = splitHeroTitle(copy.heroTitle);

  const pipelineStages = copy.pipelineStages.map((stage, idx) => ({
    ...stage,
    badgeClass: PIPELINE_BADGE_CLASSES[idx] ?? PIPELINE_BADGE_CLASSES[0],
    metric: !billingVisible && idx === 3 ? copy.flowMetricFreeTrial : stage.metric,
  }));

  const steps = copy.steps.map((step, idx) => ({
    ...step,
    num: STEP_NUMS[idx] ?? `0${idx + 1}`,
    desc: !billingVisible && idx === 2 ? copy.step3DescNoBilling : step.desc,
  }));

  const capabilities = copy.capabilities.map((cap, idx) => ({
    ...cap,
    icon: CAPABILITY_ICONS[idx] ?? Film,
    tone: idx % 2 === 0 ? "coral" : "cobalt",
  }));

  const planPreviews = copy.planPreviews.map((plan) => ({
    ...plan,
    price: PLAN_PRICES[plan.id].price,
    highlight: PLAN_PRICES[plan.id].highlight,
  }));

  return (
    <PublicPageShell>
      <div className="space-y-12 sm:space-y-20">
        {/* Hero */}
        <section className="grid grid-cols-1 gap-8 pt-2 sm:pt-4 lg:grid-cols-[minmax(0,1.08fr)_minmax(0,0.92fr)] lg:items-center lg:gap-12">
          <div className="space-y-6">
            <div className="space-y-4">
              <div className="inline-flex items-center gap-2 rounded-full border border-coral-border bg-coral-soft px-3 py-1 text-xs font-semibold text-coral-text">
                <span
                  className="pulse-live h-1.5 w-1.5 rounded-full bg-primary-fill text-primary-fill"
                  aria-hidden="true"
                />
                <span>{copy.heroEyebrow}</span>
              </div>

              <h1 className="font-display text-balance text-3xl font-bold leading-[1.06] tracking-[-0.03em] text-foreground sm:text-5xl lg:text-[3.35rem]">
                {headline.lead}
                {headline.accent ? (
                  <span className="text-primary-display">{headline.accent}</span>
                ) : null}
              </h1>

              <p className="max-w-[56ch] text-sm leading-relaxed text-muted-foreground sm:text-base">
                {copy.heroDescription}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2.5 sm:gap-3">
              {isAuthenticated ? (
                <Button asChild size="lg" className="px-5 sm:px-7">
                  <Link to={workspaceTo}>
                    <span>{workspaceLabel}</span>
                    <ArrowRight className="rtl-flip h-4 w-4" aria-hidden="true" />
                  </Link>
                </Button>
              ) : (
                <Button asChild size="lg" className="px-5 sm:px-7">
                  <Link to="/login" search={{ mode: "register" } as never}>
                    <span>{copy.ctaStartTrial}</span>
                    <ArrowRight className="rtl-flip h-4 w-4" aria-hidden="true" />
                  </Link>
                </Button>
              )}
              {billingVisible ? (
                <Button asChild variant="outline" size="lg" className="px-5 sm:px-7">
                  <Link to="/pricing">{copy.ctaViewPricing}</Link>
                </Button>
              ) : !isAuthenticated ? (
                <Button asChild variant="outline" size="lg" className="px-5 sm:px-7">
                  <Link to="/login">{copy.ctaSignIn}</Link>
                </Button>
              ) : null}
            </div>

            <div className="grid grid-cols-3 gap-3 border-t border-border-subtle pt-5 sm:gap-5">
              <div className="min-w-0">
                <div
                  dir="ltr"
                  className="font-display whitespace-nowrap text-start text-[15px] font-bold tracking-[-0.025em] tabular-nums text-foreground sm:text-2xl"
                >
                  1080p60
                </div>
                <div className="mt-0.5 text-xs text-muted-foreground">{copy.stat1Desc}</div>
              </div>
              <div className="min-w-0">
                <div className="font-display whitespace-nowrap text-[15px] font-bold tracking-[-0.025em] text-foreground sm:text-2xl">
                  {copy.stat2Title}
                </div>
                <div className="mt-0.5 text-xs text-muted-foreground">{copy.stat2Desc}</div>
              </div>
              <div className="min-w-0">
                <div
                  dir="ltr"
                  className="font-display whitespace-nowrap text-start text-[15px] font-bold tracking-[-0.025em] tabular-nums text-foreground sm:text-2xl"
                >
                  24/7
                </div>
                <div className="mt-0.5 text-xs text-muted-foreground">{copy.stat3Desc}</div>
              </div>
            </div>
          </div>

          {/* Automated Recording Flow Glass Panel */}
          <section
            aria-label={copy.flowAria}
            className="panel-glass relative overflow-hidden transition-colors duration-200 hover:border-border-hover"
          >
            <div className="flex items-center justify-between gap-2 border-b border-border-subtle bg-surface-2/65 px-4 py-3.5 sm:gap-3 sm:px-5">
              <div className="flex min-w-0 items-center gap-2">
                <span
                  className="pulse-live h-2 w-2 shrink-0 rounded-full bg-primary-fill text-primary-fill"
                  aria-hidden="true"
                />
                <span className="truncate font-display text-[13px] font-bold tracking-[-0.015em] text-foreground sm:text-sm">
                  {copy.flowTitle}
                </span>
              </div>
              <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-status-live-border bg-status-live-soft px-2 py-0.5 text-[10.5px] font-semibold text-status-live-text sm:px-2.5 sm:text-[11px]">
                <span className="h-1.5 w-1.5 rounded-full bg-status-live" aria-hidden="true" />
                <span>{copy.flowStatus}</span>
              </span>
            </div>

            <div className="divide-y divide-border-subtle">
              {pipelineStages.map((stage) => (
                <div
                  key={stage.title}
                  className="flex items-center justify-between gap-3 px-4 py-3.5 text-xs transition-colors hover:bg-surface-2/45 sm:px-5"
                >
                  <div className="min-w-0">
                    <div className="truncate text-[13px] font-semibold text-foreground">
                      {stage.title}
                    </div>
                    <div className="mt-0.5 text-[11.5px] leading-snug text-muted-foreground sm:truncate">
                      {stage.subtitle}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-2.5 sm:gap-3">
                    <span
                      className={cn(
                        "rounded-lg border px-2 py-0.5 text-[11px] font-semibold",
                        stage.badgeClass,
                      )}
                    >
                      {stage.badge}
                    </span>
                    <span className="w-auto min-w-[4.5rem] text-end font-mono text-[11.5px] tabular-nums text-muted-foreground sm:w-20">
                      {stage.metric}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </section>
        </section>

        {/* Primary content sections live inside the Mobile Curved Sheet on < 768px */}
        <MobileCurvedSheet className="space-y-14 sm:space-y-20">
          {/* 3-Step Workflow */}
          <section id="how-it-works" className="cv-section scroll-mt-24 space-y-6">
            <div className="space-y-1.5">
              <h2 className="font-display text-2xl font-bold tracking-[-0.025em] text-foreground sm:text-3xl">
                {copy.howTitle}
              </h2>
              <p className="max-w-[60ch] text-sm text-muted-foreground">{copy.howSubtitle}</p>
            </div>

            <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
              {steps.map((step) => (
                <div
                  key={step.num}
                  className="panel space-y-3 p-6 transition-colors duration-150 hover:border-border-hover"
                >
                  <div className="inline-flex h-8 min-w-10 items-center justify-center rounded-lg border border-coral-border bg-coral-soft px-2.5 font-display text-xs font-bold tabular-nums text-coral-text">
                    {step.num}
                  </div>
                  <h3 className="font-display text-base font-bold tracking-[-0.02em] text-foreground sm:text-lg">
                    {step.title}
                  </h3>
                  <p className="text-sm leading-relaxed text-muted-foreground">{step.desc}</p>
                </div>
              ))}
            </div>
          </section>

          {/* Product Demo Video (Zero-JS Click-to-Play Privacy-Enhanced Embed) */}
          <div id="demo-video" className="scroll-mt-24">
            <LandingDemoVideo seoLocale={seoLocale} />
          </div>

          {!billingVisible && !isAdmin ? <AdSlot placement="home_mid" hidden={isAdmin} /> : null}

          {/* Core Capabilities */}
          <section className="cv-section space-y-6">
            <div className="space-y-1.5">
              <h2 className="font-display text-2xl font-bold tracking-[-0.025em] text-foreground sm:text-3xl">
                {copy.capabilitiesTitle}
              </h2>
              <p className="max-w-[60ch] text-sm text-muted-foreground">
                {copy.capabilitiesSubtitle}
              </p>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              {capabilities.map((cap) => {
                const Icon = cap.icon;
                return (
                  <div
                    key={cap.title}
                    className="panel flex items-start gap-4 p-6 transition-colors duration-150 hover:border-border-hover"
                  >
                    <span
                      className={cn(
                        "grid h-10 w-10 shrink-0 place-items-center rounded-xl border",
                        cap.tone === "coral"
                          ? "border-coral-border bg-coral-soft text-coral-text"
                          : "border-cobalt-border bg-cobalt-soft text-cobalt-text",
                      )}
                    >
                      <Icon className="h-4.5 w-4.5" aria-hidden="true" />
                    </span>
                    <div className="space-y-1.5">
                      <h3 className="font-display text-base font-bold tracking-[-0.015em] text-foreground">
                        {cap.title}
                      </h3>
                      <p className="text-sm leading-relaxed text-muted-foreground">{cap.desc}</p>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>

          {/* Pricing Preview (when billing is enabled) or Featured Free Trial CTA */}
          {billingVisible ? (
            <section className="cv-section space-y-6">
              <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-end">
                <div className="space-y-1.5">
                  <h2 className="font-display text-2xl font-bold tracking-[-0.025em] text-foreground sm:text-3xl">
                    {copy.pricingTitle}
                  </h2>
                  <p className="max-w-[62ch] text-sm text-muted-foreground">
                    {copy.pricingSubtitle}
                  </p>
                </div>
                <Button asChild variant="outline" size="sm">
                  <Link to="/pricing">{copy.pricingCompare}</Link>
                </Button>
              </div>

              <div className="grid grid-cols-1 gap-5 md:grid-cols-3">
                {planPreviews.map((plan) => (
                  <div
                    key={plan.id}
                    className={cn(
                      "flex flex-col justify-between p-6 transition-colors duration-150",
                      plan.highlight ? "card-featured" : "panel hover:border-border-hover",
                    )}
                  >
                    <div className="space-y-4">
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <h3 className="font-display text-lg font-bold tracking-[-0.02em] text-foreground">
                            {plan.name}
                          </h3>
                          {plan.highlight ? (
                            <span
                              aria-hidden="true"
                              className="inline-flex h-5 w-5 items-center justify-center rounded-full border border-coral-border bg-coral-soft text-coral-text"
                            >
                              <Crown className="h-3 w-3" />
                            </span>
                          ) : null}
                        </div>
                        <span className="text-end text-xs tabular-nums text-muted-foreground">
                          {plan.summary}
                        </span>
                      </div>
                      <div className="flex items-baseline gap-1.5">
                        <span
                          dir="ltr"
                          className="font-display text-3xl font-bold tracking-[-0.03em] tabular-nums text-foreground"
                        >
                          {plan.price}
                        </span>
                        <span className="text-xs text-muted-foreground">{plan.period}</span>
                      </div>
                      <ul className="space-y-2.5 border-t border-border-subtle pt-4 text-xs text-muted-foreground">
                        {plan.bullets.map((b) => (
                          <li key={b} className="flex items-start gap-2.5">
                            <Check
                              className="mt-0.5 h-3.5 w-3.5 shrink-0 text-primary"
                              aria-hidden="true"
                            />
                            <span className="leading-relaxed">{b}</span>
                          </li>
                        ))}
                      </ul>
                    </div>

                    <div className="mt-6">
                      <Button
                        asChild
                        size="default"
                        variant={plan.highlight ? "default" : "outline"}
                        className="w-full"
                      >
                        {plan.id === "free" ? (
                          isAuthenticated ? (
                            <Link to={workspaceTo}>{workspaceLabel}</Link>
                          ) : (
                            <Link to="/login" search={{ mode: "register" } as never}>
                              {copy.ctaStartTrial}
                            </Link>
                          )
                        ) : (
                          <Link to="/pricing">
                            {interpolate(copy.choosePlan, { plan: plan.name })}
                          </Link>
                        )}
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          ) : (
            <section className="cv-section">
              <div className="card-featured flex flex-col justify-between gap-6 p-6 sm:p-8 lg:flex-row lg:items-center">
                <div className="max-w-2xl space-y-2.5">
                  <div className="inline-flex items-center gap-1.5 rounded-full border border-coral-border bg-coral-soft px-3 py-0.5 text-xs font-semibold text-coral-text">
                    {copy.freeCtaEyebrow}
                  </div>
                  <h2 className="font-display text-2xl font-bold tracking-[-0.025em] text-foreground sm:text-3xl">
                    {copy.freeCtaTitle}
                  </h2>
                  <p className="text-sm leading-relaxed text-muted-foreground">
                    {copy.freeCtaDesc}
                  </p>
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-3">
                  {isAuthenticated ? (
                    <Button asChild size="lg">
                      <Link to={workspaceTo}>
                        <span>{workspaceLabel}</span>
                        <ArrowRight className="rtl-flip h-4 w-4" aria-hidden="true" />
                      </Link>
                    </Button>
                  ) : (
                    <Button asChild size="lg">
                      <Link to="/login" search={{ mode: "register" } as never}>
                        <span>{copy.ctaStartTrial}</span>
                        <ArrowRight className="rtl-flip h-4 w-4" aria-hidden="true" />
                      </Link>
                    </Button>
                  )}
                </div>
              </div>
            </section>
          )}

          {/* Frequently Asked Questions — 100% parity with Edge FAQPage JSON-LD across all 11 languages */}
          <section
            id="faq"
            aria-labelledby="landing-faq-heading"
            className="cv-section scroll-mt-24 space-y-6"
          >
            <div className="space-y-1.5">
              <h2
                id="landing-faq-heading"
                className="font-display text-2xl font-bold tracking-[-0.025em] text-foreground sm:text-3xl"
              >
                {seoLocale.faqHeading}
              </h2>
              <p className="text-sm text-muted-foreground">{seoLocale.faqSubtitle}</p>
            </div>

            <div className="panel divide-y divide-border-subtle overflow-hidden">
              {seoLocale.faqs.map((item, idx) => (
                <details key={item.q} open={idx === 0} className="group">
                  <summary className="flex cursor-pointer list-none items-center gap-3 px-5 py-4 text-start text-sm font-semibold text-foreground transition-colors hover:bg-surface-2/55 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
                    <ChevronDown
                      className="h-4 w-4 shrink-0 text-primary transition-transform duration-150 group-open:rotate-180"
                      aria-hidden="true"
                    />
                    <span className="min-w-0 flex-1 leading-snug">{item.q}</span>
                  </summary>
                  <div className="border-t border-border-subtle/70 bg-surface-2/35 px-5 py-4 ps-12 text-sm leading-relaxed text-muted-foreground">
                    {item.a}
                  </div>
                </details>
              ))}
            </div>
          </section>

          {/* Crawlable 11-Language International Directory for Search Engine Discovery */}
          <nav
            aria-label="Languages"
            className="flex flex-wrap items-center gap-x-2.5 gap-y-2 border-t border-border-subtle pt-6 text-xs text-muted-foreground"
          >
            <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
              <Globe className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
              <span>11 Languages</span>
            </span>
            {SEO_LOCALE_ENTRIES.map((entry) => {
              const active = entry.lang === lang;
              const linkClass = cn(
                "inline-flex min-h-7 items-center rounded-lg px-2.5 py-1 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                active
                  ? "border border-coral-border bg-coral-soft font-semibold text-coral-text"
                  : "text-muted-foreground hover:bg-surface-2 hover:text-foreground",
              );
              return entry.slug ? (
                <Link
                  key={entry.lang}
                  to="/$lang"
                  params={{ lang: entry.slug }}
                  hrefLang={entry.hreflang}
                  aria-current={active ? "page" : undefined}
                  onClick={() => setLang(entry.lang)}
                  className={linkClass}
                >
                  <bdi lang={entry.lang} dir={entry.dir}>
                    {entry.nativeName}
                  </bdi>
                </Link>
              ) : (
                <Link
                  key={entry.lang}
                  to="/"
                  hrefLang={entry.hreflang}
                  aria-current={active ? "page" : undefined}
                  onClick={() => setLang(entry.lang)}
                  className={linkClass}
                >
                  <bdi lang={entry.lang} dir={entry.dir}>
                    {entry.nativeName}
                  </bdi>
                </Link>
              );
            })}
          </nav>
        </MobileCurvedSheet>
      </div>
    </PublicPageShell>
  );
}
