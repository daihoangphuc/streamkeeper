import type { Lang } from "@/lib/i18n-config";
import type { PrivacyLegalCopy } from "../types";

export { enPrivacy } from "./en";
export type { PrivacyLegalCopy } from "../types";

export const PRIVACY_LOADERS: Partial<Record<Lang, () => Promise<{ default: PrivacyLegalCopy }>>> =
  {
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
