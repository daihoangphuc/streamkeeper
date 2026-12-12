import { buildBuildTimeAdsConfig, type PublicAdsConfig } from "@/lib/ads-config";
import { useBffSelector } from "@/lib/bff-auth";

const BUILD_TIME_ADS_CONFIG: PublicAdsConfig | undefined = buildBuildTimeAdsConfig({
  VITE_ADS_ENABLED: import.meta.env.VITE_ADS_ENABLED,
  VITE_ADS_AADS_BANNER_ID: import.meta.env.VITE_ADS_AADS_BANNER_ID,
  VITE_ADS_AADS_RECT_ID: import.meta.env.VITE_ADS_AADS_RECT_ID,
  VITE_ADS_SPONSOR_URL: import.meta.env.VITE_ADS_SPONSOR_URL,
  VITE_ADS_SPONSOR_TITLE: import.meta.env.VITE_ADS_SPONSOR_TITLE,
  VITE_ADS_SPONSOR_DESC: import.meta.env.VITE_ADS_SPONSOR_DESC,
  VITE_ADS_SPONSOR_CTA: import.meta.env.VITE_ADS_SPONSOR_CTA,
  VITE_ADS_SPONSOR_BADGE: import.meta.env.VITE_ADS_SPONSOR_BADGE,
  VITE_ADS_RENEW_GATE_SECONDS: import.meta.env.VITE_ADS_RENEW_GATE_SECONDS,
  VITE_ADS_EXPORT_GATE_SECONDS: import.meta.env.VITE_ADS_EXPORT_GATE_SECONDS,
});

/**
 * Resolve runtime ad configuration from Edge BFF (`/bff/session`), falling back to
 * optional build-time `VITE_ADS_*` env vars for non-Cloudflare deployments.
 */
export function useAdsConfig(): PublicAdsConfig | null {
  const edgeAds = useBffSelector((s) => s.ads);
  return edgeAds ?? BUILD_TIME_ADS_CONFIG ?? null;
}
