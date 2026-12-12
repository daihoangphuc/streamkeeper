import { createFileRoute } from "@tanstack/react-router";

import { LandingPage } from "@/components/landing-page";
import { SEO_LOCALE_ENTRIES } from "@/lib/seo-locales";

const EN_SEO = SEO_LOCALE_ENTRIES[0]!;

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: EN_SEO.title },
      { name: "description", content: EN_SEO.description },
      { property: "og:title", content: EN_SEO.title },
      { property: "og:description", content: EN_SEO.description },
      { property: "og:type", content: "website" },
    ],
  }),
  component: LandingPage,
});
