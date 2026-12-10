import type { Lang } from "@/lib/i18n-config";
import type { CoreDict } from "./en";

export type CoreLoader = () => Promise<{ default: CoreDict }>;

/**
 * Explicit static-analyzable dynamic imports so Vite splits each non-EN core
 * dictionary into its own lazy chunk.
 */
export const CORE_LOADERS: Partial<Record<Lang, CoreLoader>> = {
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
