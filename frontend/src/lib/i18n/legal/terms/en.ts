import type { TermsLegalCopy } from "../types";

export const enTerms: TermsLegalCopy = {
  title: "Terms of Service",
  leadBilling:
    "Clear terms covering service scope, copyright responsibility, and plan entitlements on StreamKeeper.",
  leadNoBilling:
    "Clear terms covering service scope, copyright responsibility, and fair usage limits on StreamKeeper.",
  highlights: {
    personal: {
      title: "Personal & creator backups",
      desc: "Automated archiving of public broadcasts for personal and creator workflows.",
    },
    limitsBilling: {
      title: "Clear plan limits",
      desc: "Channel quotas, 7-day free trial duration, and MP4 export access clearly follow each plan tier.",
    },
    limitsNoBilling: {
      title: "Clear usage limits",
      desc: "A 2-channel quota and 7-day free trial window keep automated recording reliable for all users.",
    },
    copyright: {
      title: "Respect for copyright",
      desc: "Users remain responsible for legal rights over archived streams.",
    },
  },
  sections: {
    scope: {
      shortTitle: "Scope & Acceptance",
      title: "Acceptance of Terms & Service Scope",
      paragraphs: [
        "By creating an account, signing in, or using any feature of StreamKeeper, you agree to be bound by these Terms of Service.",
        "StreamKeeper provides automated broadcast monitoring, recording, online streaming playback, and MP4 download tools for publicly accessible livestreams to support personal backups and creator archival workflows.",
        "Territorial availability: StreamKeeper is operated from infrastructure in France (European Union) strictly for international users outside Vietnam. The service is not offered to, intended for, or available to users located in Vietnam; access from Vietnam is technically restricted, and using VPNs, proxies, or other methods to circumvent geographic restrictions is a violation of these Terms.",
      ],
    },
    accountSecurity: {
      shortTitle: "Account Security",
      title: "Account & Security Responsibilities",
      intro: "You are responsible for all activity occurring under your account:",
      bullets: [
        "Do not share private video playback links or active sessions with unauthorized third parties.",
        "Do not automate mass account creation to bypass 7-day free trial limits or abuse shared recording capacity.",
        "Notify an administrator immediately if you suspect unauthorized access to your account.",
      ],
    },
    userResponsibility: {
      shortTitle: "Copyright & DMCA",
      title: "Content Responsibility & Copyright (DMCA)",
      paragraphs: [
        "You remain solely responsible for the channels you follow and how archived recordings are used. StreamKeeper acts strictly as an automated archiving tool directed by user selection.",
        "You must not use the service to copy, redistribute, or monetize content in violation of copyright laws, platform rules, or applicable regulations.",
        "Upon receiving a valid DMCA takedown notice, administrators may disable channel monitoring and remove affected recordings without prior notice.",
      ],
    },
    plansBilling: {
      shortTitleBilling: "Plans & Billing",
      shortTitleNoBilling: "Quotas & Access",
      titleBilling: "Plans, Quotas & Billing",
      titleNoBilling: "Usage Quotas & Trial Period",
      introBilling:
        "Subscription limits and pricing are published transparently on our Pricing page:",
      introNoBilling:
        "To keep automated livestream recording stable on shared infrastructure, each account follows clear usage limits:",
      bulletsBilling: [
        "7-Day Free Trial ($0 / 7 days): up to 2 monitored channels during your first 7 days with online browser playback; MP4 download excluded.",
        "Pro ($5.99/mo): up to 10 monitored channels, unlimited MP4 downloads, and prioritized 1080p60 original-quality recording.",
        "Studio ($14.99/mo): up to 35 monitored channels (stability cap) plus all Pro features, priority export queue, and priority support.",
        "Global checkout: USD payments and tax invoices are processed securely by Polar.sh (Merchant of Record). Plan entitlements activate automatically upon verified payment confirmation.",
        "Expiration & renewal: when a 7-day trial or paid plan expires or is revoked, automated channel recording pauses automatically while existing recordings remain viewable online within the retention window. Renew or upgrade anytime to resume.",
      ],
      bulletsNoBilling: [
        "7-Day Free Access: new accounts can monitor up to 2 channels automatically, watch recordings online in the browser, and export MP4 files during the initial 7-day window.",
        "After 7 days: automated channel monitoring and new MP4 exports pause automatically to conserve server capacity, while existing recordings remain viewable online within the retention window.",
        "Future updates: any additional tiers or expanded quotas introduced later will be communicated clearly before taking effect.",
      ],
    },
    fairUse: {
      shortTitle: "Fair Use & Limits",
      title: "Fair Use & Service Protection",
      intro:
        "To keep recording reliable across all users, StreamKeeper enforces fair-use safeguards:",
      bullets: [
        "Reasonable request limits and a cap of 5 concurrent unexpired pending orders per user.",
        "Prohibition against denial-of-service attacks, vulnerability scanning, export abuse, or forged payment confirmations.",
        "MP4 export tasks may queue fairly during peak load periods.",
      ],
      bulletsNoBilling: [
        "Reasonable request rate limits to keep automated recording reliable for everyone.",
        "Prohibition against denial-of-service attacks, vulnerability scanning, or automated export abuse.",
        "MP4 export tasks may queue fairly during peak load periods.",
      ],
    },
    availability: {
      shortTitle: "Availability & Disclaimer",
      title: "Service Availability & Disclaimer",
      paragraphs: [
        'The service is provided on an "as-is" basis. While we operate redundant recording servers and automated retries to maximize reliability, uninterrupted recording cannot be guaranteed if upstream streaming platforms change protocols or experience outages.',
        "To the maximum extent permitted by law, StreamKeeper is not liable for indirect damages resulting from missed broadcast segments or scheduled retention cleanup.",
      ],
    },
    enforcement: {
      shortTitle: "Enforcement & Updates",
      title: "Enforcement & Updates to These Terms",
      paragraphs: [
        "Administrators reserve the right to suspend, restrict, or terminate accounts that materially breach these terms, forge billing transactions, or threaten platform stability.",
        "These Terms of Service may be revised periodically to reflect new capabilities or operational rules. Continued use of StreamKeeper constitutes acceptance of the latest published version.",
      ],
      paragraphsNoBilling: [
        "Administrators reserve the right to suspend, restrict, or terminate accounts that materially breach these terms, abuse shared recording capacity, or threaten platform stability.",
        "These Terms of Service may be revised periodically to reflect new capabilities or operational rules. Where material data-processing changes occur, we will request updated explicit consent.",
      ],
    },
  },
  relatedTitleBilling: "Privacy and plans",
  relatedTitleNoBilling: "Learn about your privacy",
  relatedDescBilling:
    "Learn how StreamKeeper protects your session and compare our 7-Day Free Trial, Pro, and Studio plans.",
  relatedDescNoBilling:
    "Learn how StreamKeeper protects your login session and keeps every account's data isolated.",
};

export default enTerms;
