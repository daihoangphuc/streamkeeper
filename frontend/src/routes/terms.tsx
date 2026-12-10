import { createFileRoute } from "@tanstack/react-router";
import {
  AlertTriangle,
  CreditCard,
  FileCheck,
  Gauge,
  Scale,
  Server,
  ShieldAlert,
  UserCheck,
} from "lucide-react";
import { useMemo } from "react";

import {
  LegalDocumentPage,
  type LegalHighlight,
  type LegalSection,
} from "@/components/legal/legal-document-page";
import { useLocaleBundle } from "@/lib/i18n";
import { enTerms, TERMS_LOADERS } from "@/lib/i18n/legal/terms/index";
import { useBillingVisibility } from "@/lib/use-billing-visibility";

export const Route = createFileRoute("/terms")({
  head: () => ({
    meta: [
      { title: "Terms of Service — StreamKeeper" },
      {
        name: "description",
        content: "Terms of service and fair use guidelines for StreamKeeper.",
      },
      { property: "og:title", content: "Terms of Service — StreamKeeper" },
      {
        property: "og:description",
        content: "Terms of service and fair use guidelines for StreamKeeper.",
      },
    ],
  }),
  component: TermsOfService,
});

function TermsOfService() {
  const copy = useLocaleBundle("legal-terms", TERMS_LOADERS, enTerms);
  const { billingVisible } = useBillingVisibility();

  const highlights: readonly LegalHighlight[] = useMemo(() => {
    const limits = billingVisible ? copy.highlights.limitsBilling : copy.highlights.limitsNoBilling;
    return [
      {
        icon: UserCheck,
        title: copy.highlights.personal.title,
        desc: copy.highlights.personal.desc,
      },
      { icon: CreditCard, title: limits.title, desc: limits.desc },
      { icon: Scale, title: copy.highlights.copyright.title, desc: copy.highlights.copyright.desc },
    ];
  }, [copy, billingVisible]);

  const sections: readonly LegalSection[] = useMemo(() => {
    const s = copy.sections;
    return [
      {
        id: "scope",
        icon: Server,
        shortTitle: s.scope.shortTitle,
        title: s.scope.title,
        paragraphs: s.scope.paragraphs,
      },
      {
        id: "account-security",
        icon: FileCheck,
        shortTitle: s.accountSecurity.shortTitle,
        title: s.accountSecurity.title,
        paragraphs: [s.accountSecurity.intro],
        bullets: s.accountSecurity.bullets,
      },
      {
        id: "user-responsibility",
        icon: Scale,
        shortTitle: s.userResponsibility.shortTitle,
        title: s.userResponsibility.title,
        paragraphs: s.userResponsibility.paragraphs,
      },
      {
        id: "plans-billing",
        icon: CreditCard,
        shortTitle: billingVisible
          ? s.plansBilling.shortTitleBilling
          : s.plansBilling.shortTitleNoBilling,
        title: billingVisible ? s.plansBilling.titleBilling : s.plansBilling.titleNoBilling,
        paragraphs: [billingVisible ? s.plansBilling.introBilling : s.plansBilling.introNoBilling],
        bullets: billingVisible ? s.plansBilling.bulletsBilling : s.plansBilling.bulletsNoBilling,
      },
      {
        id: "fair-use",
        icon: Gauge,
        shortTitle: s.fairUse.shortTitle,
        title: s.fairUse.title,
        paragraphs: [s.fairUse.intro],
        bullets: billingVisible ? s.fairUse.bullets : s.fairUse.bulletsNoBilling,
      },
      {
        id: "availability",
        icon: AlertTriangle,
        shortTitle: s.availability.shortTitle,
        title: s.availability.title,
        paragraphs: s.availability.paragraphs,
      },
      {
        id: "enforcement",
        icon: ShieldAlert,
        shortTitle: s.enforcement.shortTitle,
        title: s.enforcement.title,
        paragraphs: billingVisible ? s.enforcement.paragraphs : s.enforcement.paragraphsNoBilling,
      },
    ];
  }, [copy, billingVisible]);

  return (
    <LegalDocumentPage
      docId="terms"
      title={copy.title}
      lead={billingVisible ? copy.leadBilling : copy.leadNoBilling}
      highlights={highlights}
      sections={sections}
      relatedTitle={billingVisible ? copy.relatedTitleBilling : copy.relatedTitleNoBilling}
      relatedDesc={billingVisible ? copy.relatedDescBilling : copy.relatedDescNoBilling}
    />
  );
}
