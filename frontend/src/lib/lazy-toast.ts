import type { ExternalToast } from "sonner";

/**
 * Lazy wrapper around `sonner`'s `toast` so routes do not statically pull the
 * 32 KB `sonner` chunk into their initial module graph during boot/TBT.
 */
export const lazyToast = {
  success(message: string, data?: ExternalToast) {
    void import("sonner").then(({ toast }) => toast.success(message, data));
  },
  error(message: string, data?: ExternalToast) {
    void import("sonner").then(({ toast }) => toast.error(message, data));
  },
  info(message: string, data?: ExternalToast) {
    void import("sonner").then(({ toast }) => toast.info(message, data));
  },
  warning(message: string, data?: ExternalToast) {
    void import("sonner").then(({ toast }) => toast.warning(message, data));
  },
};
