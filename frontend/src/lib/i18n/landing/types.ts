export interface LandingCopy {
  workspaceAdmin: string;
  workspaceUser: string;
  heroEyebrow: string;
  heroTitle: string;
  heroDescription: string;
  ctaStartTrial: string;
  ctaViewPricing: string;
  ctaSignIn: string;
  stat1Desc: string;
  stat2Title: string;
  stat2Desc: string;
  stat3Desc: string;
  flowAria: string;
  flowTitle: string;
  flowStatus: string;
  flowMetricFreeTrial: string;
  pipelineStages: ReadonlyArray<{
    title: string;
    subtitle: string;
    badge: string;
    metric: string;
  }>;
  howTitle: string;
  howSubtitle: string;
  steps: ReadonlyArray<{
    title: string;
    desc: string;
  }>;
  step3DescNoBilling: string;
  capabilitiesTitle: string;
  capabilitiesSubtitle: string;
  capabilities: ReadonlyArray<{
    title: string;
    desc: string;
  }>;
  pricingTitle: string;
  pricingSubtitle: string;
  pricingCompare: string;
  choosePlan: string;
  planPreviews: ReadonlyArray<{
    id: "free" | "pro" | "studio";
    name: string;
    period: string;
    summary: string;
    bullets: readonly string[];
  }>;
  freeCtaEyebrow: string;
  freeCtaTitle: string;
  freeCtaDesc: string;
}
