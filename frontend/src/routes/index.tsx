import { createFileRoute } from "@tanstack/react-router";

import { LandingPage } from "@/components/landing-page";

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: "StreamKeeper — Ghi hình livestream tự động 24/7" },
      {
        name: "description",
        content:
          "Tự động theo dõi, ghi hình chất lượng gốc 1080p60, phát lại HLS và xuất MP4 không cần tự cài máy chủ.",
      },
      { property: "og:title", content: "StreamKeeper — Ghi hình livestream tự động 24/7" },
      {
        property: "og:description",
        content:
          "Tự động theo dõi, ghi hình chất lượng gốc 1080p60, phát lại HLS và xuất MP4 không cần tự cài máy chủ.",
      },
      { property: "og:type", content: "website" },
    ],
  }),
  component: LandingPage,
});
