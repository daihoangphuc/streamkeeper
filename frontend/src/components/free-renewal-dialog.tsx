import { useMutation, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, Clock, Loader2, RefreshCw } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { AdSlot } from "@/components/ads/ad-slot";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useAdConsent } from "@/lib/ad-consent";
import { resolveAdRenderPlan } from "@/lib/ads-config";
import { describeApiError } from "@/lib/api-error";
import { fmtDate } from "@/lib/format";
import { useT } from "@/lib/i18n";
import { lazyToast as toast } from "@/lib/lazy-toast";
import { qk } from "@/lib/queries";
import { usersRepository } from "@/lib/repositories/users";
import { useAdsConfig } from "@/lib/use-ads-config";
import { useCurrentUser } from "@/lib/use-current-user";

export interface FreeRenewalDialogProps {
  open: boolean;
  onOpenChange: (next: boolean) => void;
  onRenewed?: () => void;
}

/**
 * Self-serve 7-day free access check-in renewal dialog.
 *
 * Replaces dead-end trial lockouts in ad-supported mode (`BILLING_MODE="hidden"`):
 * lets active users extend free recording & MP4 export for +7 days with zero payment
 * details, auto-resuming channels that were paused on expiry.
 */
export function FreeRenewalDialog({ open, onOpenChange, onRenewed }: FreeRenewalDialogProps) {
  const tr = useT();
  const queryClient = useQueryClient();
  const adsConfig = useAdsConfig();
  const adConsent = useAdConsent();
  const {
    isAdmin,
    isPlanExpired,
    canRenewFree,
    freeCheckinDays,
    freeCheckinWindowDays,
    nextFreeCheckinAt,
    trialDaysRemaining,
  } = useCurrentUser({ enabled: open });

  const hasGateAd = useMemo(
    () =>
      !isAdmin && resolveAdRenderPlan("action_gate", adsConfig, adConsent, false).kind !== "none",
    [isAdmin, adsConfig, adConsent],
  );
  const gateSeconds = hasGateAd && adsConfig ? adsConfig.renewGateSeconds : 0;

  const [secondsLeft, setSecondsLeft] = useState<number>(0);
  const [errorObj, setErrorObj] = useState<unknown>(null);

  useEffect(() => {
    if (!open) {
      setSecondsLeft(0);
      setErrorObj(null);
      return;
    }
    setErrorObj(null);
    if (!canRenewFree || gateSeconds <= 0) {
      setSecondsLeft(0);
      return;
    }
    setSecondsLeft(gateSeconds);
    const id = window.setInterval(() => {
      setSecondsLeft((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(id);
  }, [open, canRenewFree, gateSeconds]);

  const renewMutation = useMutation({
    mutationFn: () => usersRepository.renewFreeAccess(),
    onSuccess: (res) => {
      queryClient.setQueryData(qk.currentUser(), res.profile);
      void queryClient.invalidateQueries({ queryKey: qk.targets() });
      setErrorObj(null);
      onOpenChange(false);
      onRenewed?.();
      toast.success(
        tr("checkin.renewedToast", { days: res.renewed_days }),
        res.resumed_targets > 0
          ? {
              description: tr("checkin.renewedResumedDesc", { count: res.resumed_targets }),
            }
          : undefined,
      );
    },
    onError: (err) => {
      setErrorObj(err);
    },
  });

  const confirmDisabled = !canRenewFree || secondsLeft > 0 || renewMutation.isPending;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md space-y-3">
        <DialogHeader>
          <div className="inline-flex items-center gap-2 text-foreground">
            <RefreshCw className="h-5 w-5 shrink-0 text-primary" aria-hidden="true" />
            <DialogTitle>{tr("checkin.dialogTitle", { days: freeCheckinDays })}</DialogTitle>
          </div>
          <DialogDescription>
            {isPlanExpired
              ? tr("checkin.dialogDescExpired", { days: freeCheckinDays })
              : tr("checkin.dialogDescActive", { days: freeCheckinDays })}
          </DialogDescription>
        </DialogHeader>

        <ul className="space-y-1.5 rounded-xl border border-border-subtle bg-surface-2/60 p-3.5 text-xs leading-relaxed text-muted-foreground">
          <li className="flex items-start gap-2">
            <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-success" aria-hidden="true" />
            <span>{tr("checkin.bulletFreeForever")}</span>
          </li>
          <li className="flex items-start gap-2">
            <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-success" aria-hidden="true" />
            <span>{tr("checkin.bulletAutoResume")}</span>
          </li>
        </ul>

        {!canRenewFree ? (
          <div className="flex items-start gap-2 rounded-xl border border-border-subtle bg-surface-2/40 p-3 text-xs text-muted-foreground">
            <Clock className="mt-0.5 h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
            <span>
              {nextFreeCheckinAt
                ? tr("checkin.notEligibleYetDate", {
                    days: trialDaysRemaining ?? freeCheckinDays,
                    date: fmtDate(nextFreeCheckinAt),
                  })
                : tr("checkin.notEligibleYet", { window: freeCheckinWindowDays })}
            </span>
          </div>
        ) : hasGateAd ? (
          <AdSlot placement="action_gate" eager hidden={isAdmin} />
        ) : null}

        {errorObj ? (
          <p role="alert" className="text-xs text-destructive">
            {describeApiError(errorObj).message}
          </p>
        ) : null}

        <DialogFooter className="mt-3 gap-2 border-t border-border-subtle pt-5">
          <Button
            type="button"
            variant="outline"
            disabled={renewMutation.isPending}
            onClick={() => onOpenChange(false)}
          >
            {tr("common.cancel")}
          </Button>
          <Button
            type="button"
            disabled={confirmDisabled}
            onClick={() => renewMutation.mutate()}
            className="gap-1.5"
          >
            {renewMutation.isPending ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                {tr("checkin.renewingBtn")}
              </>
            ) : secondsLeft > 0 ? (
              tr("checkin.countdownBtn", { seconds: secondsLeft })
            ) : (
              tr("checkin.confirmBtn", { days: freeCheckinDays })
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
