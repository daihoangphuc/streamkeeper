import { useState } from "react";
import { ExternalLink, Play } from "lucide-react";

import {
  DEMO_VIDEO_DURATION_LABEL,
  DEMO_VIDEO_YOUTUBE_ID,
  type SeoLocaleEntry,
} from "@/lib/seo-locales";

const DEMO_VIDEO_WATCH_URL = `https://youtu.be/${DEMO_VIDEO_YOUTUBE_ID}`;
const DEMO_VIDEO_EMBED_URL = `https://www.youtube-nocookie.com/embed/${DEMO_VIDEO_YOUTUBE_ID}?autoplay=1&rel=0&modestbranding=1`;

export function LandingDemoVideo({ seoLocale }: { seoLocale: SeoLocaleEntry }) {
  const [activated, setActivated] = useState(false);

  return (
    <section aria-labelledby="landing-demo-video-heading" className="cv-section space-y-5">
      <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-end">
        <div className="space-y-1.5">
          <h2
            id="landing-demo-video-heading"
            className="font-display text-2xl font-bold tracking-[-0.025em] text-foreground sm:text-3xl"
          >
            {seoLocale.demoVideoHeading}
          </h2>
          <p className="max-w-[65ch] text-sm text-muted-foreground">
            {seoLocale.demoVideoSubtitle}
          </p>
        </div>

        <a
          href={DEMO_VIDEO_WATCH_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex shrink-0 items-center gap-1.5 self-start text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:self-auto"
        >
          <span>{seoLocale.demoVideoWatchOnYoutube}</span>
          <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
        </a>
      </div>

      <div className="panel overflow-hidden transition-colors duration-200 hover:border-border-hover">
        <div className="relative aspect-video w-full overflow-hidden bg-canvas">
          {activated ? (
            <iframe
              src={DEMO_VIDEO_EMBED_URL}
              title={seoLocale.demoVideoHeading}
              allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
              referrerPolicy="strict-origin-when-cross-origin"
              allowFullScreen
              className="h-full w-full border-0"
            />
          ) : (
            <button
              type="button"
              onClick={() => setActivated(true)}
              aria-label={seoLocale.demoVideoPlayLabel}
              className="group/play relative block h-full w-full cursor-pointer text-start focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary"
            >
              <img
                src="/og-card.png"
                alt={seoLocale.ogImageAlt}
                width={1200}
                height={630}
                loading="lazy"
                decoding="async"
                className="h-full w-full object-cover transition-transform duration-300 group-hover/play:scale-[1.02]"
              />
              <span
                className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/55 via-black/20 to-black/15 transition-colors duration-200 group-hover/play:from-black/65 group-hover/play:via-black/30"
                aria-hidden="true"
              />
              <span
                className="pointer-events-none absolute inset-0 flex items-center justify-center"
                aria-hidden="true"
              >
                <span className="flex h-16 w-16 items-center justify-center rounded-full bg-primary-fill text-primary-fill-foreground shadow-(--shadow-primary-hover) ring-4 ring-black/35 transition-transform duration-200 group-hover/play:scale-110 group-active/play:scale-95 sm:h-20 sm:w-20">
                  <Play className="ml-1 h-7 w-7 fill-current sm:h-9 sm:w-9" />
                </span>
              </span>
              <span
                dir="ltr"
                className="pointer-events-none absolute bottom-3 end-3 inline-flex items-center gap-1.5 rounded-md border border-white/15 bg-black/75 px-2.5 py-1 text-xs font-semibold tabular-nums text-white backdrop-blur-sm"
                aria-hidden="true"
              >
                <span>1080p</span>
                <span className="text-white/45">·</span>
                <span>{DEMO_VIDEO_DURATION_LABEL}</span>
              </span>
            </button>
          )}
        </div>
      </div>
    </section>
  );
}
