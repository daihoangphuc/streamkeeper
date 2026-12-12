import { createFileRoute, notFound, redirect } from "@tanstack/react-router";
import { useEffect } from "react";

import { LandingPage } from "@/components/landing-page";
import { getLang, setLang } from "@/lib/i18n";
import { resolveSeoLocaleSlug } from "@/lib/seo-locales";

function LocalizedLandingRoute() {
  const { lang: slug } = Route.useParams();
  const entry = resolveSeoLocaleSlug(slug);

  useEffect(() => {
    if (entry && getLang() !== entry.lang) {
      setLang(entry.lang);
    }
  }, [entry]);

  return <LandingPage />;
}

export const Route = createFileRoute("/$lang")({
  beforeLoad: ({ params }) => {
    const normalized = params.lang.trim().toLowerCase();
    if (normalized === "en") {
      throw redirect({ to: "/", replace: true });
    }
    const entry = resolveSeoLocaleSlug(params.lang);
    if (!entry) {
      throw notFound();
    }
    if (params.lang !== entry.slug) {
      throw redirect({ to: "/$lang", params: { lang: entry.slug }, replace: true });
    }
  },
  head: ({ params }) => {
    const entry = resolveSeoLocaleSlug(params.lang);
    if (!entry) return {};
    return {
      meta: [
        { title: entry.title },
        { name: "description", content: entry.description },
        { property: "og:title", content: entry.title },
        { property: "og:description", content: entry.description },
        { property: "og:type", content: "website" },
      ],
    };
  },
  component: LocalizedLandingRoute,
});
