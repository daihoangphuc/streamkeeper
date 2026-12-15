import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Download, Loader2, ShieldCheck, Trash2 } from "lucide-react";
import { useEffect, useId, useState, type FormEvent } from "react";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { describeApiError } from "@/lib/api-error";
import { setAdConsent, useAdConsent } from "@/lib/ad-consent";
import { setApiKeyCredential } from "@/lib/auth-token";
import { logoutBff, markBffLoggingOut, useBffSession } from "@/lib/bff-auth";
import { fmtDate } from "@/lib/format";
import { useT } from "@/lib/i18n";
import { purgeGlobalQueryCache, qk } from "@/lib/queries";
import { usersRepository } from "@/lib/repositories/users";
import { useAdsConfig } from "@/lib/use-ads-config";
import { useCurrentUser } from "@/lib/use-current-user";

export function PrivacyDataDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (next: boolean) => void;
}) {
  const tr = useT();
  const queryClient = useQueryClient();
  const bff = useBffSession();
  const adsConfig = useAdsConfig();
  const adConsent = useAdConsent();
  const cookieAdsActive =
    adsConfig?.requiresConsent === false ? adConsent !== "contextual" : adConsent === "all";
  const { name, isAdmin, isEnvAdmin, privacyConsentAt, privacyPolicyVersion } = useCurrentUser({
    enabled: open,
  });

  const nameInputId = useId();
  const deleteCheckId = useId();
  const [displayName, setDisplayName] = useState(name ?? "");
  const [deleteConfirmed, setDeleteConfirmed] = useState(false);

  useEffect(() => {
    if (open) {
      setDisplayName(name ?? "");
      setDeleteConfirmed(false);
    }
  }, [open, name]);

  const updateNameMutation = useMutation({
    mutationFn: (nextName: string) =>
      usersRepository.updateMyProfile({ name: nextName.trim() || null }),
    onSuccess: (updated) => {
      queryClient.setQueryData(qk.currentUser(), updated);
      void import("sonner").then(({ toast }) => {
        toast.success(tr("privacyDialog.nameSavedToast"));
      });
    },
    onError: (err) => {
      void import("sonner").then(({ toast }) => {
        toast.error(describeApiError(err).message);
      });
    },
  });

  const exportMutation = useMutation({
    mutationFn: () => usersRepository.exportMyData(),
    onSuccess: (payload) => {
      const blob = new Blob([JSON.stringify(payload, null, 2)], {
        type: "application/json;charset=utf-8",
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `streamkeeper-my-data-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      void import("sonner").then(({ toast }) => {
        toast.success(tr("privacyDialog.exportSuccessToast"));
      });
    },
    onError: (err) => {
      void import("sonner").then(({ toast }) => {
        toast.error(describeApiError(err).message);
      });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: () =>
      usersRepository.deleteMyAccount({
        confirm: true,
        withdraw_consent: true,
      }),
    onSuccess: () => {
      markBffLoggingOut(true);
      onOpenChange(false);
      setApiKeyCredential(null);
      purgeGlobalQueryCache();
      void import("sonner").then(({ toast }) => {
        toast.success(tr("privacyDialog.deletedToast"), {
          description: tr("privacyDialog.deletedDesc"),
        });
      });
      if (bff.enabled) {
        void logoutBff().finally(() => {
          window.location.assign("/");
        });
        return;
      }
      window.location.assign("/");
    },
    onError: (err) => {
      void import("sonner").then(({ toast }) => {
        toast.error(describeApiError(err).message);
      });
    },
  });

  function handleSaveName(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    updateNameMutation.mutate(displayName);
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg space-y-4">
        <DialogHeader>
          <div className="inline-flex items-center gap-2 text-foreground">
            <ShieldCheck className="h-5 w-5 shrink-0 text-primary" aria-hidden="true" />
            <DialogTitle>{tr("privacyDialog.title")}</DialogTitle>
          </div>
          <DialogDescription>{tr("privacyDialog.desc")}</DialogDescription>
        </DialogHeader>

        {/* Consent & Data Minimization Summary */}
        <div className="space-y-1.5 rounded-xl border border-border-subtle bg-surface-2/60 p-3.5 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-foreground">
              {tr("privacyDialog.consentStatusLabel")}
            </span>
            <span className="font-mono text-[11px] text-primary">
              {privacyConsentAt
                ? tr("privacyDialog.consentRecorded", {
                    date: fmtDate(privacyConsentAt),
                    version: privacyPolicyVersion ?? "2026-12-12",
                  })
                : tr("privacyDialog.consentPending")}
            </span>
          </div>
          <p className="leading-relaxed text-muted-foreground">
            {tr("privacyDialog.dataClassNote")}
          </p>
        </div>

        {/* Right to Rectification: Display Name */}
        <form onSubmit={handleSaveName} className="space-y-2">
          <Label htmlFor={nameInputId} className="text-xs font-medium">
            {tr("privacyDialog.displayNameLabel")}
          </Label>
          <div className="flex items-center gap-2">
            <Input
              id={nameInputId}
              value={displayName}
              maxLength={120}
              onChange={(event) => setDisplayName(event.target.value)}
              placeholder={tr("privacyDialog.displayNamePlaceholder")}
              className="h-9 text-sm"
            />
            <Button
              type="submit"
              size="sm"
              variant="outline"
              disabled={updateNameMutation.isPending}
              className="shrink-0"
            >
              {updateNameMutation.isPending ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              ) : (
                tr("privacyDialog.saveName")
              )}
            </Button>
          </div>
        </form>

        {/* Ad Preferences (GDPR / Cookie-free toggle) */}
        {adsConfig?.enabled && !isAdmin ? (
          <div className="space-y-2 rounded-xl border border-border-subtle p-3.5">
            <div className="space-y-0.5">
              <div className="text-xs font-semibold text-foreground">
                {tr("ads.preferencesTitle")}
              </div>
              <p className="text-xs leading-relaxed text-muted-foreground">
                {tr("ads.preferencesDesc")}
              </p>
            </div>
            {adsConfig.hasCookieProviders ? (
              <div className="flex flex-wrap gap-2 pt-1">
                <Button
                  type="button"
                  size="sm"
                  variant={cookieAdsActive ? "outline" : "default"}
                  onClick={() => setAdConsent("contextual")}
                >
                  {tr("ads.consentContextualBtn")}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={cookieAdsActive ? "default" : "outline"}
                  onClick={() => setAdConsent("all")}
                >
                  {tr("ads.consentAcceptBtn")}
                </Button>
              </div>
            ) : (
              <p className="text-[11px] font-medium text-primary">
                {tr("ads.preferencesCookieFreeOnly")}
              </p>
            )}
          </div>
        ) : null}

        {/* Right to Access / Data Portability */}
        <div className="flex flex-col justify-between gap-3 rounded-xl border border-border-subtle p-3.5 sm:flex-row sm:items-center">
          <div className="space-y-0.5">
            <div className="text-xs font-semibold text-foreground">
              {tr("privacyDialog.exportTitle")}
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {tr("privacyDialog.exportDesc")}
            </p>
          </div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={exportMutation.isPending}
            onClick={() => exportMutation.mutate()}
            className="shrink-0 gap-1.5"
          >
            {exportMutation.isPending ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            {tr("privacyDialog.exportBtn")}
          </Button>
        </div>

        {/* Right to Withdraw Consent & Immediate Permanent Erasure */}
        <div className="space-y-3 rounded-xl border border-destructive/35 bg-destructive/8 p-3.5">
          <div className="space-y-1">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-destructive">
              <Trash2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>{tr("privacyDialog.deleteTitle")}</span>
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {tr("privacyDialog.deleteDesc")}
            </p>
          </div>

          {isEnvAdmin ? (
            <p className="text-xs text-muted-foreground">{tr("privacyDialog.adminProtected")}</p>
          ) : (
            <>
              <div className="flex items-start gap-2.5">
                <Checkbox
                  id={deleteCheckId}
                  checked={deleteConfirmed}
                  onCheckedChange={(next) => setDeleteConfirmed(next === true)}
                  className="mt-0.5"
                />
                <label
                  htmlFor={deleteCheckId}
                  className="cursor-pointer text-xs leading-snug text-foreground"
                >
                  {tr("privacyDialog.deleteConfirmCheck")}
                </label>
              </div>
              <Button
                type="button"
                variant="destructive"
                size="sm"
                disabled={!deleteConfirmed || deleteMutation.isPending}
                onClick={() => deleteMutation.mutate()}
                className="w-full gap-1.5"
              >
                {deleteMutation.isPending ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                    {tr("privacyDialog.deletingBtn")}
                  </>
                ) : (
                  <>
                    <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                    {tr("privacyDialog.deleteBtn")}
                  </>
                )}
              </Button>
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
