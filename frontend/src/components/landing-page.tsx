import { Link } from "@tanstack/react-router";
import { Check, ChevronDown, Cloud, Film, Globe, Lock, Smartphone } from "lucide-react";

import { AdSlot } from "@/components/ads/ad-slot";
import { LandingDemoVideo } from "@/components/landing-demo-video";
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
  "bg-live/12 text-live",
  "bg-record/12 text-record",
  "bg-signal/12 text-signal",
  "bg-success/12 text-success",
] as const;

const STEP_NUMS = ["01", "02", "03"] as const;
const CAPABILITY_ICONS = [Film, Cloud, Lock, Smartphone] as const;

const PLAN_PRICES: Record<"free" | "pro" | "studio", { price: string; highlight: boolean }> = {
  free: { price: "$0", highlight: false },
  pro: { price: "$5.99", highlight: true },
  studio: { price: "$14.99", highlight: false },
};

export function LandingPage() {
  const lang = useLang();
  const seoLocale = getSeoLocaleByLang(lang);
  const copy = useLocaleBundle("landing", LANDING_LOADERS, enLanding);
  const isAuthenticated = usePublicAuthState();
  const { isAdmin } = useCurrentUser({ enabled: isAuthenticated });
  const { billingVisible } = useBillingVisibility();
  const workspaceTo = isAdmin ? "/dashboard" : "/targets";
  const workspaceLabel = isAdmin ? copy.workspaceAdmin : copy.workspaceUser;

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
  }));

  const planPreviews = copy.planPreviews.map((plan) => ({
    ...plan,
    price: PLAN_PRICES[plan.id].price,
    highlight: PLAN_PRICES[plan.id].highlight,
  }));

  return (
    <PublicPageShell>
      <div className="space-y-16 sm:space-y-20">
        {/* Hero */}
        <section className="grid grid-cols-1 gap-8 lg:grid-cols-[minmax(0,1.05fr)_minmax(0,0.95fr)] lg:items-center lg:gap-12">
          <div className="space-y-6">
            <div className="space-y-3">
              <p className="text-xs font-medium text-primary">{copy.heroEyebrow}</p>
              <h1 className="text-balance text-3xl font-bold leading-[1.1] tracking-tight text-foreground sm:text-4xl lg:text-5xl">
                {copy.heroTitle}
              </h1>
              <p className="max-w-[58ch] text-sm leading-relaxed text-muted-foreground sm:text-base">
                {copy.heroDescription}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-3">
              {isAuthenticated ? (
                <Button asChild size="lg">
                  <Link to={workspaceTo}>{workspaceLabel}</Link>
                </Button>
              ) : (
                <Button asChild size="lg">
                  <Link to="/login" search={{ mode: "register" } as never}>
                    {copy.ctaStartTrial}
                  </Link>
                </Button>
              )}
              {billingVisible ? (
                <Button asChild variant="outline" size="lg">
                  <Link to="/pricing">{copy.ctaViewPricing}</Link>
                </Button>
              ) : !isAuthenticated ? (
                <Button asChild variant="outline" size="lg">
                  <Link to="/login">{copy.ctaSignIn}</Link>
                </Button>
              ) : null}
            </div>

            <div className="grid grid-cols-1 gap-4 border-t border-border pt-5 min-[380px]:grid-cols-3">
              <div className="min-w-0">
                <div
                  dir="ltr"
                  className="font-display text-start text-base font-bold tracking-tight tabular-nums sm:text-xl"
                >
                  1080p60
                </div>
                <div className="mt-0.5 text-xs text-muted-foreground">{copy.stat1Desc}</div>
              </div>
              <div className="min-w-0">
                <div className="font-display text-base font-bold tracking-tight sm:text-xl">
                  {copy.stat2Title}
                </div>
                <div className="mt-0.5 text-xs text-muted-foreground">{copy.stat2Desc}</div>
              </div>
              <div className="min-w-0">
                <div
                  dir="ltr"
                  className="font-display text-start text-base font-bold tracking-tight tabular-nums sm:text-xl"
                >
                  24/7
                </div>
                <div className="mt-0.5 text-xs text-muted-foreground">{copy.stat3Desc}</div>
              </div>
            </div>
          </div>

          {/* Automated Capture Pipeline Panel */}
          <section aria-label={copy.flowAria} className="panel overflow-hidden">
            <div className="flex items-center justify-between border-b border-border bg-surface-2/70 px-4 py-2.5">
              <div className="flex items-center gap-2">
                <span className="h-2 w-2 rounded-full bg-live" aria-hidden="true" />
                <span className="text-xs font-semibold text-foreground">{copy.flowTitle}</span>
              </div>
              <span className="text-xs font-medium text-success">{copy.flowStatus}</span>
            </div>

            <div className="divide-y divide-border px-4">
              {pipelineStages.map((stage) => (
                <div
                  key={stage.title}
                  className="flex items-center justify-between gap-3 py-3 text-xs"
                >
                  <div className="min-w-0">
                    <div className="truncate font-semibold text-foreground">{stage.title}</div>
                    <div className="mt-0.5 text-[11px] leading-snug text-muted-foreground sm:truncate">
                      {stage.subtitle}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-2 sm:gap-3">
                    <span
                      className={cn(
                        "rounded px-2 py-0.5 text-[11px] font-semibold",
                        stage.badgeClass,
                      )}
                    >
                      {stage.badge}
                    </span>
                    <span className="w-auto min-w-[4.25rem] text-end tabular-nums text-muted-foreground sm:w-20">
                      {stage.metric}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </section>
        </section>

        {/* 3-Step Workflow */}
        <section className="cv-section space-y-5">
          <div className="space-y-1">
            <h2 className="text-xl font-bold tracking-tight sm:text-2xl">{copy.howTitle}</h2>
            <p className="text-sm text-muted-foreground">{copy.howSubtitle}</p>
          </div>

          <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
            {steps.map((step) => (
              <div key={step.num} className="panel space-y-2.5 p-5">
                <div className="font-display text-xs font-bold tabular-nums text-primary">
                  {step.num}
                </div>
                <h3 className="text-base font-bold tracking-tight text-foreground">{step.title}</h3>
                <p className="text-sm leading-relaxed text-muted-foreground">{step.desc}</p>
              </div>
            ))}
          </div>
        </section>

        {/* Product Demo Video (Zero-JS Click-to-Play Privacy-Enhanced Embed) */}
        <LandingDemoVideo seoLocale={seoLocale} />

        {!billingVisible && !isAdmin ? <AdSlot placement="home_mid" hidden={isAdmin} /> : null}

        {/* Core Capabilities */}
        <section className="cv-section space-y-5">
          <div className="space-y-1">
            <h2 className="text-xl font-bold tracking-tight sm:text-2xl">
              {copy.capabilitiesTitle}
            </h2>
            <p className="text-sm text-muted-foreground">{copy.capabilitiesSubtitle}</p>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            {capabilities.map((cap) => {
              const Icon = cap.icon;
              return (
                <div key={cap.title} className="panel flex items-start gap-4 p-5">
                  <span className="grid h-8 w-8 shrink-0 place-items-center rounded-md bg-primary/10 text-primary">
                    <Icon className="h-4 w-4" aria-hidden="true" />
                  </span>
                  <div className="space-y-1.5">
                    <h3 className="text-sm font-bold text-foreground sm:text-base">{cap.title}</h3>
                    <p className="text-sm leading-relaxed text-muted-foreground">{cap.desc}</p>
                  </div>
                </div>
              );
            })}
          </div>
        </section>

        {/* Pricing Preview (when billing is enabled) or Free Trial CTA (when billing is hidden) */}
        {billingVisible ? (
          <section className="cv-section space-y-5">
            <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-end">
              <div className="space-y-1">
                <h2 className="text-xl font-bold tracking-tight sm:text-2xl">
                  {copy.pricingTitle}
                </h2>
                <p className="text-sm text-muted-foreground">{copy.pricingSubtitle}</p>
              </div>
              <Button asChild variant="outline" size="sm">
                <Link to="/pricing">{copy.pricingCompare}</Link>
              </Button>
            </div>

            <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
              {planPreviews.map((plan) => (
                <div
                  key={plan.id}
                  className={cn(
                    "panel flex flex-col justify-between p-5",
                    plan.highlight && "border-t-2 border-t-primary",
                  )}
                >
                  <div className="space-y-3">
                    <div className="flex items-baseline justify-between gap-2">
                      <h3 className="text-base font-bold">{plan.name}</h3>
                      <span className="text-xs tabular-nums text-muted-foreground">
                        {plan.summary}
                      </span>
                    </div>
                    <div className="flex items-baseline gap-1.5">
                      <span dir="ltr" className="font-display text-2xl font-bold tabular-nums">
                        {plan.price}
                      </span>
                      <span className="text-xs text-muted-foreground">{plan.period}</span>
                    </div>
                    <ul className="space-y-2 border-t border-border pt-3 text-xs text-muted-foreground">
                      {plan.bullets.map((b) => (
                        <li key={b} className="flex items-start gap-2">
                          <Check
                            className="mt-0.5 h-3.5 w-3.5 shrink-0 text-primary"
                            aria-hidden="true"
                          />
                          <span>{b}</span>
                        </li>
                      ))}
                    </ul>
                  </div>

                  <div className="mt-5">
                    <Button
                      asChild
                      size="sm"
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
            <div className="panel flex flex-col justify-between gap-6 border-t-2 border-t-primary p-6 sm:p-8 lg:flex-row lg:items-center">
              <div className="max-w-2xl space-y-2">
                <p className="text-xs font-medium text-primary">{copy.freeCtaEyebrow}</p>
                <h2 className="text-xl font-bold tracking-tight sm:text-2xl">
                  {copy.freeCtaTitle}
                </h2>
                <p className="text-sm leading-relaxed text-muted-foreground">{copy.freeCtaDesc}</p>
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-3">
                {isAuthenticated ? (
                  <Button asChild size="lg">
                    <Link to={workspaceTo}>{workspaceLabel}</Link>
                  </Button>
                ) : (
                  <Button asChild size="lg">
                    <Link to="/login" search={{ mode: "register" } as never}>
                      {copy.ctaStartTrial}
                    </Link>
                  </Button>
                )}
              </div>
            </div>
          </section>
        )}

        {/* Frequently Asked Questions — 100% parity with Edge FAQPage JSON-LD across all 11 languages */}
        <section aria-labelledby="landing-faq-heading" className="cv-section space-y-5">
          <div className="space-y-1">
            <h2 id="landing-faq-heading" className="text-xl font-bold tracking-tight sm:text-2xl">
              {seoLocale.faqHeading}
            </h2>
            <p className="text-sm text-muted-foreground">{seoLocale.faqSubtitle}</p>
          </div>

          <div className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card shadow-(--shadow-panel)">
            {seoLocale.faqs.map((item, idx) => (
              <details key={item.q} open={idx === 0} className="group">
                <summary className="flex cursor-pointer list-none items-center gap-3 px-5 py-4 text-start text-sm font-semibold text-foreground transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
                  <ChevronDown
                    className="h-4 w-4 shrink-0 text-primary transition-transform duration-150 group-open:rotate-180"
                    aria-hidden="true"
                  />
                  <span className="min-w-0 flex-1 leading-snug">{item.q}</span>
                </summary>
                <div className="border-t border-border/60 bg-surface-2/30 px-5 py-4 ps-12 text-sm leading-relaxed text-muted-foreground">
                  {item.a}
                </div>
              </details>
            ))}
          </div>
        </section>

        {/* Crawlable 11-Language International Directory for Search Engine Discovery */}
        <nav
          aria-label="Languages"
          className="flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-border pt-6 text-xs text-muted-foreground"
        >
          <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
            <Globe className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
            <span>11 Languages</span>
          </span>
          {SEO_LOCALE_ENTRIES.map((entry) => {
            const active = entry.lang === lang;
            const linkClass = cn(
              "inline-flex min-h-7 items-center rounded-md px-2 py-1 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              active
                ? "bg-primary/12 font-semibold text-primary"
                : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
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
      </div>
    </PublicPageShell>
  );
}
