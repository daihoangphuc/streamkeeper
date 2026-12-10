import type { LandingCopy } from "./types";

export const enLanding: LandingCopy = {
  workspaceAdmin: "Open console",
  workspaceUser: "Manage channels",
  heroEyebrow: "Automated broadcast archiving",
  heroTitle: "Record every livestream automatically, without missing a frame.",
  heroDescription:
    "Monitor TikTok Live channels 24/7, automatically record in original quality as soon as creators go live, watch right in your browser, and download MP4 files whenever you need — no server setup required.",
  ctaStartTrial: "Start 7-day free trial",
  ctaViewPricing: "View pricing",
  ctaSignIn: "Sign in",
  stat1Desc: "Crisp original quality",
  stat2Title: "Watch & MP4",
  stat2Desc: "Watch online or download",
  stat3Desc: "Always-on live detection",
  flowAria: "Automated recording workflow",
  flowTitle: "Automated Recording Flow",
  flowStatus: "Always-on 24/7",
  flowMetricFreeTrial: "7-day free",
  pipelineStages: [
    {
      title: "Live Detection",
      subtitle: "Automatic live status checks",
      badge: "Auto",
      metric: "24/7",
    },
    {
      title: "Auto Recording",
      subtitle: "Starts recording as soon as a stream begins",
      badge: "Record",
      metric: "1080p60",
    },
    {
      title: "Online Playback",
      subtitle: "Smooth streaming on mobile and desktop",
      badge: "Watch",
      metric: "Any device",
    },
    {
      title: "MP4 Download",
      subtitle: "Export crisp video in original quality",
      badge: "MP4",
      metric: "Pro+",
    },
  ],
  howTitle: "How it works",
  howSubtitle: "Set it up once and let automated monitoring and archiving handle every broadcast.",
  steps: [
    {
      title: "Add channels to monitor",
      desc: "Enter a handle or pick creators from Discovery to start automatic monitoring.",
    },
    {
      title: "Detect and record automatically",
      desc: "StreamKeeper watches live status 24/7 and starts recording in original quality as soon as a creator goes live.",
    },
    {
      title: "Watch online or download MP4",
      desc: "Watch smoothly in your browser on desktop or mobile, and download MP4 files with one click on Pro.",
    },
  ],
  step3DescNoBilling:
    "Watch smoothly in your browser on desktop or mobile, and download MP4 files with one click.",
  capabilitiesTitle: "Built for reliable livestream archiving",
  capabilitiesSubtitle:
    "From live detection to smooth browser playback and MP4 downloads, everything works automatically.",
  capabilities: [
    {
      title: "Original 1080p60 capture quality",
      desc: "Preserves the highest available picture resolution and audio clarity directly from the broadcast.",
    },
    {
      title: "Automatic cloud storage",
      desc: "Recordings are saved and organized automatically by channel — zero servers or technical setup needed.",
    },
    {
      title: "Private per-account workspace",
      desc: "Channels and saved videos remain strictly private to your account with fast, secure Google sign-in.",
    },
    {
      title: "Built for desktop and mobile",
      desc: "Every screen and video player adapts smoothly across phones, tablets, and desktops in light or dark mode.",
    },
  ],
  pricingTitle: "Choose the plan that fits your volume",
  pricingSubtitle:
    "Try free for 7 days with 2 monitored channels, and upgrade to Pro or Studio anytime for continuous capture and MP4 downloads.",
  pricingCompare: "Compare all features",
  choosePlan: "Choose {plan}",
  planPreviews: [
    {
      id: "free",
      name: "Free Trial",
      period: "/ 7 days",
      summary: "7-day trial · 2 channels",
      bullets: [
        "24/7 original-quality recording for 7 days",
        "Smooth online playback on any device, no card required",
      ],
    },
    {
      id: "pro",
      name: "Pro",
      period: "/ month",
      summary: "10 channels + Unlimited MP4 export",
      bullets: ["Unlimited MP4 downloads", "Priority 1080p60 recording quality"],
    },
    {
      id: "studio",
      name: "Studio",
      period: "/ month",
      summary: "35 channels + Priority MP4 queue",
      bullets: ["Built for Agencies and editors", "All Pro features plus priority support"],
    },
  ],
  freeCtaEyebrow: "7-day free access · No card required",
  freeCtaTitle: "Start automated livestream recording today",
  freeCtaDesc:
    "Sign in with Google to monitor 2 channels automatically 24/7 for 7 days, watch smoothly in your browser, and download original-quality MP4 videos.",
};

export default enLanding;
