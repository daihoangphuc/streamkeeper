import type { Lang } from "@/lib/i18n-config";
import type { LandingCopy } from "./types";

export { enLanding } from "./en";
export type { LandingCopy } from "./types";

export const LANDING_LOADERS: Partial<Record<Lang, () => Promise<{ default: LandingCopy }>>> = {
  "zh-CN": () => import("./zh-CN"),
  "zh-TW": () => import("./zh-TW"),
  ja: () => import("./ja"),
  tr: () => import("./tr"),
  vi: () => import("./vi"),
  pt: () => import("./pt"),
  ko: () => import("./ko"),
  ru: () => import("./ru"),
  ar: () => import("./ar"),
  es: () => import("./es"),
  ms: () => import("./ms"),
};
