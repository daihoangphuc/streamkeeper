import { createFileRoute } from "@tanstack/react-router";

import { LandingPage } from "@/components/landing-page";

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: "StreamKeeper — 24/7 Automated Livestream Archiving" },
      {
        name: "description",
        content:
          "Automatically monitor live channels 24/7, record original 1080p60 quality, stream HLS playback, and export MP4 with zero server setup.",
      },
      { property: "og:title", content: "StreamKeeper — 24/7 Automated Livestream Archiving" },
      {
        property: "og:description",
        content:
          "Automatically monitor live channels 24/7, record original 1080p60 quality, stream HLS playback, and export MP4 with zero server setup.",
      },
      { property: "og:type", content: "website" },
    ],
  }),
  component: LandingPage,
});
