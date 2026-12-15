import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Loader2, ShieldCheck } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";

import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { describeApiError } from "@/lib/api-error";
import { setApiKeyCredential } from "@/lib/auth-token";
import { logoutBff, markBffLoggingOut, useBffSession } from "@/lib/bff-auth";
import { useT } from "@/lib/i18n";
import { clearPendingPrivacyConsent, hasPendingPrivacyConsent } from "@/lib/privacy-consent";
import { purgeGlobalQueryCache, qk } from "@/lib/queries";
import { usersRepository } from "@/lib/repositories/users";
import { useCurrentUser } from "@/lib/use-current-user";

export function PrivacyConsentGate() {
  const tr = useT();
  const queryClient = useQueryClient();
  const bff = useBffSession();
  const { isAdmin, requiresPrivacyConsent, currentPrivacyPolicyVersion, user } = useCurrentUser({
    enabled: true,
  });

  const checkboxId = useId();
  const [checked, setChecked] = useState(false);
  const [errorObj, setErrorObj] = useState<unknown>(null);
  const [autoSubmitting, setAutoSubmitting] = useState<boolean>(() => hasPendingPrivacyConsent());
  const autoSubmittedRef = useRef(false);

  const consentMutation = useMutation({
    mutationFn: ({ policyVersion }: { policyVersion: string; silent?: boolean }) =>
      usersRepository.recordMyConsent({
        accepted: true,
        policy_version: policyVersion,
        purposes: ["account_authentication", "service_operation"],
      }),
    onSuccess: (updatedProfile, vars) => {
      clearPendingPrivacyConsent();
      queryClient.setQueryData(qk.currentUser(), updatedProfile);
      setErrorObj(null);
      if (!vars.silent) {
        void import("sonner").then(({ toast }) => {
          toast.success(tr("privacy.gateRecordedToast"));
        });
      }
    },
    onError: (err) => {
      clearPendingPrivacyConsent();
      setAutoSubmitting(false);
      setErrorObj(err);
    },
  });

  // Automatically persist consent right after OAuth redirect if the user already ticked
  // the explicit unchecked opt-in box on /login within the last 15 minutes, without
  // flashing the modal while the background request is in flight.
  useEffect(() => {
    if (!user || isAdmin || !requiresPrivacyConsent || autoSubmittedRef.current) return;
    if (!hasPendingPrivacyConsent()) {
      setAutoSubmitting(false);
      return;
    }
    autoSubmittedRef.current = true;
    setAutoSubmitting(true);
    consentMutation.mutate({ policyVersion: currentPrivacyPolicyVersion, silent: true });
  }, [user, isAdmin, requiresPrivacyConsent, currentPrivacyPolicyVersion, consentMutation]);

  if (!user || isAdmin || !requiresPrivacyConsent || autoSubmitting) {
    return null;
  }

  function handleSignOut() {
    markBffLoggingOut(true);
    setApiKeyCredential(null);
    purgeGlobalQueryCache();
    if (bff.enabled) {
      void logoutBff().finally(() => {
        window.location.assign("/login");
      });
      return;
    }
    window.location.assign("/login");
  }

  return (
    <AlertDialog open>
      <AlertDialogContent
        onEscapeKeyDown={(event) => event.preventDefault()}
        className="max-w-lg space-y-2"
      >
        <AlertDialogHeader>
          <div className="mb-1 inline-flex items-center gap-2 text-primary">
            <ShieldCheck className="h-5 w-5 shrink-0" aria-hidden="true" />
            <AlertDialogTitle>{tr("privacy.gateTitle")}</AlertDialogTitle>
          </div>
          <AlertDialogDescription>{tr("privacy.gateDesc")}</AlertDialogDescription>
        </AlertDialogHeader>

        <ul className="space-y-2 rounded-xl border border-border-subtle bg-surface-2/60 p-3.5 text-xs leading-relaxed text-muted-foreground">
          <li>• {tr("privacy.gateBulletBasic")}</li>
          <li>• {tr("privacy.gateBulletRights")}</li>
        </ul>

        <div className="flex items-start gap-2.5 pt-1">
          <Checkbox
            id={checkboxId}
            checked={checked}
            onCheckedChange={(next) => {
              setChecked(next === true);
              if (errorObj) setErrorObj(null);
            }}
            aria-required="true"
            className="mt-0.5"
          />
          <label
            htmlFor={checkboxId}
            className="cursor-pointer text-xs leading-relaxed text-foreground"
          >
            {tr("privacy.consentCheckboxLead")}{" "}
            <a
              href="/privacy"
              target="_blank"
              rel="noopener noreferrer"
              className="font-medium text-primary underline underline-offset-2"
            >
              {tr("nav.privacyPolicy")}
            </a>{" "}
            {tr("privacy.consentAnd")}{" "}
            <a
              href="/terms"
              target="_blank"
              rel="noopener noreferrer"
              className="font-medium text-primary underline underline-offset-2"
            >
              {tr("nav.termsOfService")}
            </a>
            {tr("common.sentenceEnd")}
          </label>
        </div>

        {errorObj ? (
          <p role="alert" className="text-xs text-destructive">
            {describeApiError(errorObj).message}
          </p>
        ) : null}

        <AlertDialogFooter className="gap-2 pt-2 sm:justify-between">
          <Button
            type="button"
            variant="outline"
            disabled={consentMutation.isPending}
            onClick={handleSignOut}
          >
            {tr("shell.logout")}
          </Button>
          <Button
            type="button"
            disabled={!checked || consentMutation.isPending}
            onClick={() => consentMutation.mutate({ policyVersion: currentPrivacyPolicyVersion })}
          >
            {consentMutation.isPending ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                {tr("privacy.gateSaving")}
              </>
            ) : (
              tr("privacy.gateSubmit")
            )}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
