import { createFileRoute } from "@tanstack/react-router";
import {
  Database,
  EyeOff,
  FileCheck,
  HardDrive,
  KeyRound,
  Lock,
  RefreshCw,
  Share2,
  Trash2,
} from "lucide-react";
import { useMemo } from "react";

import {
  LegalDocumentPage,
  type LegalHighlight,
  type LegalSection,
} from "@/components/legal/legal-document-page";
import { useLocaleBundle } from "@/lib/i18n";
import { enPrivacy, PRIVACY_LOADERS } from "@/lib/i18n/legal/privacy/index";
import { useBillingVisibility } from "@/lib/use-billing-visibility";

export const Route = createFileRoute("/privacy")({
  head: () => ({
    meta: [
      { title: "Privacy Policy — StreamKeeper" },
      { name: "description", content: "StreamKeeper privacy policy and data handling practices." },
      { property: "og:title", content: "Privacy Policy — StreamKeeper" },
      {
        property: "og:description",
        content: "StreamKeeper privacy policy and data handling practices.",
      },
    ],
  }),
  component: PrivacyPolicy,
});

function PrivacyPolicy() {
  const copy = useLocaleBundle("legal-privacy", PRIVACY_LOADERS, enPrivacy);
  const { billingVisible } = useBillingVisibility();

  const highlights: readonly LegalHighlight[] = useMemo(
    () => [
      { icon: Lock, title: copy.highlights[0].title, desc: copy.highlights[0].desc },
      { icon: Database, title: copy.highlights[1].title, desc: copy.highlights[1].desc },
      { icon: EyeOff, title: copy.highlights[2].title, desc: copy.highlights[2].desc },
    ],
    [copy],
  );

  const sections: readonly LegalSection[] = useMemo(() => {
    const s = copy.sections;
    return [
      {
        id: "data-collected",
        icon: KeyRound,
        shortTitle: s.dataCollected.shortTitle,
        title: s.dataCollected.title,
        paragraphs: [s.dataCollected.intro],
        bullets: [
          s.dataCollected.bulletGoogle,
          s.dataCollected.bulletActivity,
          ...(billingVisible ? [s.dataCollected.bulletBilling] : []),
          s.dataCollected.bulletTech,
        ],
      },
      {
        id: "data-usage",
        icon: FileCheck,
        shortTitle: s.dataUsage.shortTitle,
        title: s.dataUsage.title,
        paragraphs: [s.dataUsage.intro],
        bullets: [
          billingVisible ? s.dataUsage.bulletAuthBilling : s.dataUsage.bulletAuthNoBilling,
          s.dataUsage.bulletCore,
          ...(billingVisible ? [s.dataUsage.bulletBillingVerify] : []),
          s.dataUsage.bulletProtect,
        ],
      },
      {
        id: "session-isolation",
        icon: Lock,
        shortTitle: s.sessionIsolation.shortTitle,
        title: s.sessionIsolation.title,
        paragraphs: s.sessionIsolation.paragraphs,
      },
      {
        id: "third-parties",
        icon: Share2,
        shortTitle: s.thirdParties.shortTitle,
        title: s.thirdParties.title,
        paragraphs: [s.thirdParties.intro],
        bullets: [
          s.thirdParties.bulletGoogle,
          s.thirdParties.bulletNetwork,
          s.thirdParties.bulletAds,
          ...(billingVisible ? [s.thirdParties.bulletPayment] : []),
        ],
      },
      {
        id: "retention",
        icon: HardDrive,
        shortTitle: s.retention.shortTitle,
        title: s.retention.title,
        paragraphs: s.retention.paragraphs,
      },
      {
        id: "user-rights",
        icon: Trash2,
        shortTitle: s.userRights.shortTitle,
        title: s.userRights.title,
        paragraphs: [s.userRights.intro],
        bullets: [
          billingVisible ? s.userRights.bulletInspectBilling : s.userRights.bulletInspectNoBilling,
          s.userRights.bulletManage,
          s.userRights.bulletDelete,
          s.userRights.bulletDmca,
        ],
      },
      {
        id: "policy-updates",
        icon: RefreshCw,
        shortTitle: s.policyUpdates.shortTitle,
        title: s.policyUpdates.title,
        paragraphs: s.policyUpdates.paragraphs,
      },
    ];
  }, [copy, billingVisible]);

  return (
    <LegalDocumentPage
      docId="privacy"
      title={copy.title}
      lead={copy.lead}
      highlights={highlights}
      sections={sections}
      relatedTitle={billingVisible ? copy.relatedTitleBilling : copy.relatedTitleNoBilling}
      relatedDesc={billingVisible ? copy.relatedDescBilling : copy.relatedDescNoBilling}
    />
  );
}
