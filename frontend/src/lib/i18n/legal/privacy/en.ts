import type { PrivacyLegalCopy } from "../types";

export const enPrivacy: PrivacyLegalCopy = {
  title: "Privacy Policy",
  lead: "StreamKeeper collects only essential account information, secures your login sessions, and keeps every user's data private.",
  highlights: [
    {
      title: "Secure sessions",
      desc: "Google sessions are securely encrypted without storing passwords or sensitive tokens in your browser.",
    },
    {
      title: "Private per-account data",
      desc: "Monitored channels and recordings are strictly separated per account.",
    },
    {
      title: "No data selling",
      desc: "Only basic identity details (email, name, avatar) are used to run your account.",
    },
  ],
  sections: {
    dataCollected: {
      shortTitle: "Scope & Data Collected",
      title: "Scope & Information We Collect",
      intro:
        "This Privacy Policy applies to eligible international visitors and users accessing StreamKeeper outside Vietnam. The service is not offered in Vietnam and does not knowingly collect personal data from users located in Vietnam. We collect only basic personal data strictly necessary to operate the platform securely (never sensitive personal data or behavioral advertising profiles):",
      bulletGoogle:
        "Google account profile: email address, display name, and profile picture used to create and identify your account.",
      bulletActivity:
        "Workspace activity: monitored livestream channels, recording preferences, capture history, and recordings linked to your account.",
      bulletBilling:
        "Billing order records: payment order code, selected plan tier, billing cycle, and transaction reference when you initiate an upgrade. StreamKeeper never collects or stores credit card numbers, CVVs, or banking passwords.",
      bulletTech:
        "Basic technical logs: IP address, browser type, and access diagnostics for abuse prevention and troubleshooting.",
    },
    dataUsage: {
      shortTitle: "How We Use Data",
      title: "How We Use Collected Information",
      intro: "Collected information is used strictly to deliver and protect the service:",
      bulletAuthBilling:
        "Authenticate sessions securely and apply your subscription limits (Free Trial, Pro, Studio).",
      bulletAuthNoBilling: "Authenticate sessions securely and apply your account usage quotas.",
      bulletCore:
        "Monitor broadcast status, record live streams, provide online playback, and generate MP4 downloads for your configured channels.",
      bulletBillingVerify:
        "Verify and activate valid plan upgrades accurately and prevent duplicate transactions.",
      bulletProtect:
        "Protect system infrastructure against automated spam and unauthorized access.",
    },
    sessionIsolation: {
      shortTitle: "Sessions & Isolation",
      title: "Session Security & Account Privacy",
      paragraphs: [
        "When you sign in with Google, your session is protected using encrypted server-managed secure cookies.",
        "No passwords or sensitive credentials are stored in browser local storage, minimizing account exposure.",
        "Monitored channels and saved recordings are strictly scoped to your account, and video playback links automatically expire to prevent unauthorized sharing.",
        "Platform administrators only inspect workspace channels or recordings in read-only mode when providing technical support or enforcing valid DMCA/compliance requests, with every access logged for audit accountability.",
      ],
    },
    thirdParties: {
      shortTitle: "Third-Party Processors",
      title: "Essential Infrastructure Providers",
      intro:
        "StreamKeeper never sells, rents, or trades your personal information for advertising. Data flows only through essential infrastructure required to run the service:",
      bulletGoogle:
        "Google Identity Services: authenticates your Google account when you choose to sign in.",
      bulletNetwork:
        "EU & global cloud security infrastructure: primary account and application servers are hosted in France (European Union), protected and delivered through Cloudflare's global edge network with TLS and AES-256-GCM encryption.",
      bulletAds:
        "Sandboxed advertising & sponsor partners: to keep StreamKeeper free without paid subscriptions, selected workspace pages may display isolated, sandboxed banner ads. Ads default to cookie-free contextual delivery without access to your account session, and you can switch ad cookie preferences anytime via Account → Privacy & My Data.",
      bulletPayment:
        "Payment verification partners (when upgrading): receive only the order code and amount required to confirm upgrades.",
    },
    retention: {
      shortTitle: "Retention & Cleanup",
      title: "Recording Retention & Automated Cleanup",
      paragraphs: [
        "Archived recordings are stored on managed cloud storage according to active platform retention policies (default 7 days). Expired temporary MP4 exports, recordings past retention windows, and inactive expired free-trial accounts (after 30 days past expiry) are purged automatically.",
        "When you delete a recording, remove a channel, or delete your account via Account → Privacy & My Data, your personal data and ownership links are removed immediately; underlying storage files are permanently deleted once no remaining account references them.",
      ],
    },
    userRights: {
      shortTitle: "Your Rights & DMCA",
      title: "Your Rights & Takedown Requests (DMCA)",
      intro: "You remain in control of your account data on StreamKeeper:",
      bulletInspectBilling:
        "Inspect your active plan entitlements, channel quota usage, and recent upgrade orders directly in the web app.",
      bulletInspectNoBilling:
        "Inspect your active trial status and channel quota usage directly in the web app.",
      bulletManage:
        "Add, pause, or delete monitored channels and recordings linked to your account at any time.",
      bulletDelete:
        "Download a JSON copy of your personal data, edit your display name, or withdraw consent and permanently delete your account immediately via Account → Privacy & My Data. Administrator requests are acknowledged within 2 business days.",
      bulletDmca:
        "Submit copyright takedown (DMCA) notices with specific channel or recording links for prompt review and removal.",
    },
    policyUpdates: {
      shortTitle: "Updates & Contact",
      title: "Policy Updates & Administrator Contact",
      paragraphs: [
        "This Privacy Policy may be updated periodically as new features or service improvements are introduced. The current effective version is always published here.",
        "For privacy inquiries, full account deletion requests, or copyright takedown notices, please reach out directly to the StreamKeeper platform administrator.",
      ],
    },
  },
  relatedTitleBilling: "Explore Terms and Pricing",
  relatedTitleNoBilling: "Explore Terms of Service",
  relatedDescBilling:
    "Review fair-use guidelines, content ownership rules, and available subscription tiers.",
  relatedDescNoBilling: "Review fair-use guidelines, trial quotas, and content ownership rules.",
};

export default enPrivacy;
