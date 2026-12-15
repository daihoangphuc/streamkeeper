import { Download } from "lucide-react";
import { useEffect, useState } from "react";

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
import { markExportGatePassed } from "@/lib/ads-config";
import { useT } from "@/lib/i18n";

export interface SupportActionGateDialogProps {
  open: boolean;
  onOpenChange: (next: boolean) => void;
  countdownSeconds: number;
  onProceed: () => void;
}

/**
 * Transparent short support countdown before free MP4 exports/downloads when an
 * ad unit is configured. Triggering `onProceed()` directly from the user's button
 * click preserves browser trusted-gesture requirements for `showSaveFilePicker()`.
 */
export function SupportActionGateDialog({
  open,
  onOpenChange,
  countdownSeconds,
  onProceed,
}: SupportActionGateDialogProps) {
  const tr = useT();
  const [secondsLeft, setSecondsLeft] = useState<number>(0);

  useEffect(() => {
    if (!open) {
      setSecondsLeft(0);
      return;
    }
    const clamped = Math.max(0, Math.min(15, Math.round(countdownSeconds)));
    setSecondsLeft(clamped);
    if (clamped <= 0) return;
    const id = window.setInterval(() => {
      setSecondsLeft((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(id);
  }, [open, countdownSeconds]);

  function handleContinue() {
    if (secondsLeft > 0) return;
    markExportGatePassed();
    onOpenChange(false);
    onProceed();
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md space-y-3">
        <DialogHeader>
          <div className="inline-flex items-center gap-2 text-foreground">
            <Download className="h-5 w-5 shrink-0 text-primary" aria-hidden="true" />
            <DialogTitle>{tr("ads.exportGateTitle")}</DialogTitle>
          </div>
          <DialogDescription>{tr("ads.exportGateDesc")}</DialogDescription>
        </DialogHeader>

        <AdSlot placement="action_gate" eager />

        <DialogFooter className="mt-3 gap-2 border-t border-border-subtle pt-5">
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            {tr("common.cancel")}
          </Button>
          <Button type="button" disabled={secondsLeft > 0} onClick={handleContinue}>
            {secondsLeft > 0
              ? tr("ads.exportGateWaitBtn", { seconds: secondsLeft })
              : tr("ads.exportGateContinueBtn")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
