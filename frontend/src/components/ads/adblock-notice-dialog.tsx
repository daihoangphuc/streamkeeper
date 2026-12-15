import { RefreshCw, ShieldAlert } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { dismissAdblockNotice } from "@/lib/adblock-state";
import { useT } from "@/lib/i18n";

export interface AdblockNoticeDialogProps {
  open: boolean;
}

/**
 * Polite, dismissible once-per-session notice shown only when a verified ad-frame
 * script load fails with a network block (zero false positives for EU unconsented
 * visitors or admins).
 */
export function AdblockNoticeDialog({ open }: AdblockNoticeDialogProps) {
  const tr = useT();
  const host = typeof window !== "undefined" ? window.location.host : "streamkeeper.dpdns.org";

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) dismissAdblockNotice();
      }}
    >
      <DialogContent className="max-w-md space-y-3">
        <DialogHeader>
          <div className="inline-flex items-center gap-2 text-foreground">
            <ShieldAlert className="h-5 w-5 shrink-0 text-warn" aria-hidden="true" />
            <DialogTitle>{tr("ads.adblockTitle")}</DialogTitle>
          </div>
          <DialogDescription>{tr("ads.adblockDesc")}</DialogDescription>
        </DialogHeader>

        <div className="rounded-xl border border-border-subtle bg-surface-2/60 p-3 text-xs leading-relaxed text-muted-foreground">
          {tr("ads.adblockStepHint", { host })}
        </div>

        <DialogFooter className="gap-2 pt-2">
          <Button type="button" variant="outline" onClick={dismissAdblockNotice}>
            {tr("ads.adblockContinueBtn")}
          </Button>
          <Button type="button" className="gap-1.5" onClick={() => window.location.reload()}>
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{tr("ads.adblockReloadBtn")}</span>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
