export interface LegalHighlightCopy {
  title: string;
  desc: string;
}

export interface LegalSectionCopy {
  id: string;
  shortTitle: string;
  title: string;
  paragraphs: readonly string[];
  bullets?: readonly string[];
}

export interface PrivacyLegalCopy {
  title: string;
  lead: string;
  highlights: readonly [LegalHighlightCopy, LegalHighlightCopy, LegalHighlightCopy];
  sections: {
    dataCollected: {
      shortTitle: string;
      title: string;
      intro: string;
      bulletGoogle: string;
      bulletActivity: string;
      bulletBilling: string;
      bulletTech: string;
    };
    dataUsage: {
      shortTitle: string;
      title: string;
      intro: string;
      bulletAuthBilling: string;
      bulletAuthNoBilling: string;
      bulletCore: string;
      bulletBillingVerify: string;
      bulletProtect: string;
    };
    sessionIsolation: {
      shortTitle: string;
      title: string;
      paragraphs: readonly string[];
    };
    thirdParties: {
      shortTitle: string;
      title: string;
      intro: string;
      bulletGoogle: string;
      bulletNetwork: string;
      bulletAds: string;
      bulletPayment: string;
    };
    retention: {
      shortTitle: string;
      title: string;
      paragraphs: readonly string[];
    };
    userRights: {
      shortTitle: string;
      title: string;
      intro: string;
      bulletInspectBilling: string;
      bulletInspectNoBilling: string;
      bulletManage: string;
      bulletDelete: string;
      bulletDmca: string;
    };
    policyUpdates: {
      shortTitle: string;
      title: string;
      paragraphs: readonly string[];
    };
  };
  relatedTitleBilling: string;
  relatedTitleNoBilling: string;
  relatedDescBilling: string;
  relatedDescNoBilling: string;
}

export interface TermsLegalCopy {
  title: string;
  leadBilling: string;
  leadNoBilling: string;
  highlights: {
    personal: LegalHighlightCopy;
    limitsBilling: LegalHighlightCopy;
    limitsNoBilling: LegalHighlightCopy;
    copyright: LegalHighlightCopy;
  };
  sections: {
    scope: {
      shortTitle: string;
      title: string;
      paragraphs: readonly string[];
    };
    accountSecurity: {
      shortTitle: string;
      title: string;
      intro: string;
      bullets: readonly string[];
    };
    userResponsibility: {
      shortTitle: string;
      title: string;
      paragraphs: readonly string[];
    };
    plansBilling: {
      shortTitleBilling: string;
      shortTitleNoBilling: string;
      titleBilling: string;
      titleNoBilling: string;
      introBilling: string;
      introNoBilling: string;
      bulletsBilling: readonly string[];
      bulletsNoBilling: readonly string[];
    };
    fairUse: {
      shortTitle: string;
      title: string;
      intro: string;
      bullets: readonly string[];
      bulletsNoBilling: readonly string[];
    };
    availability: {
      shortTitle: string;
      title: string;
      paragraphs: readonly string[];
    };
    enforcement: {
      shortTitle: string;
      title: string;
      paragraphs: readonly string[];
      paragraphsNoBilling: readonly string[];
    };
  };
  relatedTitleBilling: string;
  relatedTitleNoBilling: string;
  relatedDescBilling: string;
  relatedDescNoBilling: string;
}
