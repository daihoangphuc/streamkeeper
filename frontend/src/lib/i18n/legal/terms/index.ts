import type { Lang } from "@/lib/i18n-config";
import type { TermsLegalCopy } from "../types";

export { enTerms } from "./en";
export type { TermsLegalCopy } from "../types";

export const TERMS_LOADERS: Partial<Record<Lang, () => Promise<{ default: TermsLegalCopy }>>> = {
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
