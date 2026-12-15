import { createFileRoute, Link, useNavigate, useRouterState } from "@tanstack/react-router";
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import { KeyRound, Loader2 } from "lucide-react";
import { markPendingPrivacyConsent } from "@/lib/privacy-consent";
import { AuroraBackground } from "@/components/aurora-background";
import { BrandLogo } from "@/components/brand-logo";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { TurnstileWidget } from "@/components/turnstile-widget";
import { LangToggle, ThemeToggle } from "@/components/user-menu";
import { isApiBaseUrlConfigured } from "@/lib/api-client";
import { hasAnyAuthCredential, setApiKeyCredential } from "@/lib/auth-token";
import {
  initBffSession,
  loginBffWithApiKey,
  startBffGoogleLogin,
  useBffSession,
} from "@/lib/bff-auth";
import { type I18nKey, useLang, useT } from "@/lib/i18n";
import { purgeGlobalQueryCache } from "@/lib/queries";
import { getLocalizedLandingPath } from "@/lib/seo-locales";
import { useBillingVisibility } from "@/lib/use-billing-visibility";

export const Route = createFileRoute("/login")({
  head: () => ({
    meta: [{ title: "Sign in — StreamKeeper" }, { name: "robots", content: "noindex" }],
  }),
  component: Login,
});

function sanitizeRedirect(raw: string | null, fallback = "/"): string {
  if (!raw) return fallback;
  const trimmed = raw.trim();
  if (
    !trimmed.startsWith("/") ||
    trimmed.startsWith("//") ||
    trimmed.startsWith("/\\") ||
    trimmed === "/login" ||
    trimmed.startsWith("/login?")
  ) {
    return fallback;
  }
  return trimmed;
}

function formatCallbackError(raw: string | null, tr: (key: I18nKey) => string): string | null {
  if (!raw) return null;
  const code = raw.toLowerCase();
  if (code.includes("access_denied") || code.includes("cancelled")) {
    return tr("page.login.callbackCancelled");
  }
  if (code.includes("unauthorized") || code.includes("forbidden")) {
    return tr("page.login.callbackUnauthorized");
  }
  if (code.includes("state") || code.includes("expired")) {
    return tr("page.login.callbackExpired");
  }
  return tr("page.login.callbackFailed");
}

function Login() {
  const tr = useT();
  const lang = useLang();
  const navigate = useNavigate();
  const bff = useBffSession();
  const { billingVisible } = useBillingVisibility();

  const consentCheckboxId = useId();
  const [privacyConsent, setPrivacyConsent] = useState(false);
  const [showConsentError, setShowConsentError] = useState(false);
  const [apiKey, setApiKey] = useState("");
  const [turnstileToken, setTurnstileToken] = useState<string | null>(null);
  const [turnstileResetNonce, setTurnstileResetNonce] = useState(0);
  const apiKeyInputRef = useRef<HTMLInputElement | null>(null);
  const [errorState, setErrorState] = useState<
    { kind: "key"; key: I18nKey } | { kind: "raw"; message: string } | null
  >(null);
  const error =
    errorState === null ? "" : errorState.kind === "key" ? tr(errorState.key) : errorState.message;
  const [submitting, setSubmitting] = useState(false);

  const searchStr = useRouterState({ select: (s) => s.location.searchStr });
  const params = useMemo(() => new URLSearchParams(searchStr), [searchStr]);
  const isRegister = params.get("mode") === "register";
  const allowBreakGlassApiKey = params.get("apikey") === "1";
  const reason = params?.get("reason");
  const callbackError = formatCallbackError(params?.get("error") ?? null, tr);
  const defaultRedirect = getLocalizedLandingPath(lang);
  const redirect = sanitizeRedirect(params?.get("redirect") ?? null, defaultRedirect);

  useEffect(() => {
    void initBffSession();
  }, []);

  const showGoogleButton = bff.enabled && bff.googleEnabled;
  const showApiKeyLogin = !showGoogleButton || allowBreakGlassApiKey;
  const isAlreadyAuthed = bff.enabled ? bff.authenticated : hasAnyAuthCredential();

  useEffect(() => {
    if (bff.checked && isAlreadyAuthed && !reason && !callbackError) {
      void navigate({ to: redirect, replace: true });
    }
  }, [bff.checked, callbackError, isAlreadyAuthed, navigate, reason, redirect]);

  useEffect(() => {
    if (showGoogleButton && allowBreakGlassApiKey) {
      apiKeyInputRef.current?.focus();
    }
  }, [allowBreakGlassApiKey, showGoogleButton]);

  async function submitApiKey(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const key = apiKey.trim();
    if (!key) {
      setErrorState({ kind: "key", key: "page.login.apiKeyRequired" });
      apiKeyInputRef.current?.focus();
      return;
    }
    setErrorState(null);
    setSubmitting(true);
    purgeGlobalQueryCache();
    const currentBff = bff.checked ? bff : await initBffSession();
    if (currentBff.enabled) {
      if (currentBff.turnstileSiteKey && !turnstileToken) {
        setErrorState({ kind: "key", key: "page.login.turnstileRequired" });
        setSubmitting(false);
        return;
      }
      try {
        await loginBffWithApiKey(key, turnstileToken ?? undefined);
        void navigate({ to: redirect, replace: true });
      } catch (err) {
        setErrorState(
          err instanceof Error
            ? { kind: "raw", message: err.message }
            : { kind: "key", key: "page.login.reason" },
        );
        if (currentBff.turnstileSiteKey) {
          setTurnstileResetNonce((n) => n + 1);
        }
        setSubmitting(false);
      }
      return;
    }
    setApiKeyCredential(key);
    void navigate({ to: redirect, replace: true });
  }

  return (
    <div className="min-app-frame mobile-nav-safe-pad relative flex w-full items-center justify-center overflow-x-clip bg-background px-4 pt-20 pb-12 sm:py-12 md:pb-12">
      <AuroraBackground variant="hero" />
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:start-4 focus:top-4 focus:z-50 focus:rounded-md focus:bg-primary-fill focus:px-3 focus:py-2 focus:text-sm focus:font-medium focus:text-primary-fill-foreground focus:outline-none focus:ring-2 focus:ring-ring"
      >
        {tr("shell.skipToContent")}
      </a>
      <div className="absolute end-4 top-4 z-20 flex items-center gap-2">
        <LangToggle />
        <ThemeToggle />
      </div>

      <main
        id="main-content"
        tabIndex={-1}
        className="sk-page-enter relative z-10 w-full max-w-md focus:outline-none"
      >
        <div className="mb-6 flex items-center justify-center sm:justify-start">
          <Link
            to={defaultRedirect as "/"}
            aria-label="StreamKeeper"
            className="group inline-flex items-center rounded-lg py-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <BrandLogo size="lg" />
          </Link>
        </div>

        <div className="panel-glass space-y-5 p-6 sm:p-8">
          <div className="space-y-1.5">
            <h1 className="font-display text-2xl font-bold tracking-[-0.025em] text-foreground">
              {isRegister ? tr("page.login.registerTitle") : tr("page.login.title")}
            </h1>
            <p className="text-sm leading-relaxed text-muted-foreground">
              {isRegister ? tr("page.login.registerSubtitle") : tr("page.login.subtitle")}
            </p>
          </div>

          {reason === "unauthorized" ? (
            <div
              role="status"
              className="rounded-md border border-warn/40 bg-warn/10 px-3.5 py-2.5 text-xs text-muted-foreground"
            >
              {tr("page.login.reason")}
            </div>
          ) : null}

          {callbackError ? (
            <div
              role="alert"
              className="rounded-md border border-destructive/40 bg-destructive/5 px-3.5 py-2.5 text-xs text-destructive"
            >
              {callbackError}
            </div>
          ) : null}

          {!isApiBaseUrlConfigured() ? (
            <div
              role="alert"
              className="rounded-md border border-destructive/40 bg-destructive/5 px-3.5 py-2.5 text-xs text-muted-foreground"
            >
              {tr("page.login.missingEnv")}
            </div>
          ) : null}

          {showGoogleButton ? (
            <div className="space-y-3.5">
              <div className="flex items-start gap-2.5 rounded-xl border border-border-subtle bg-surface-2/65 p-3.5">
                <Checkbox
                  id={consentCheckboxId}
                  checked={privacyConsent}
                  onCheckedChange={(next) => {
                    setPrivacyConsent(next === true);
                    if (showConsentError) setShowConsentError(false);
                  }}
                  aria-required="true"
                  aria-invalid={showConsentError || undefined}
                  aria-describedby={showConsentError ? "privacy-consent-error" : undefined}
                  className="mt-0.5"
                />
                <label
                  htmlFor={consentCheckboxId}
                  className="cursor-pointer text-xs leading-relaxed text-muted-foreground"
                >
                  {tr("privacy.consentCheckboxLead")}{" "}
                  <Link
                    to="/privacy"
                    className="font-medium text-foreground underline underline-offset-2 hover:text-primary"
                  >
                    {tr("nav.privacyPolicy")}
                  </Link>{" "}
                  {tr("privacy.consentAnd")}{" "}
                  <Link
                    to="/terms"
                    className="font-medium text-foreground underline underline-offset-2 hover:text-primary"
                  >
                    {tr("nav.termsOfService")}
                  </Link>
                  {tr("common.sentenceEnd")}
                </label>
              </div>
              {showConsentError ? (
                <p id="privacy-consent-error" role="alert" className="text-xs text-destructive">
                  {tr("privacy.consentRequired")}
                </p>
              ) : null}
              <Button
                type="button"
                size="lg"
                onClick={() => {
                  if (!privacyConsent) {
                    setShowConsentError(true);
                    return;
                  }
                  markPendingPrivacyConsent();
                  startBffGoogleLogin(redirect);
                }}
                className="flex w-full items-center justify-center gap-2.5 py-3 text-sm font-medium transition-colors"
              >
                <svg className="h-4 w-4" viewBox="0 0 24 24" aria-hidden="true">
                  <path
                    fill="currentColor"
                    d="M21.35 11.1h-9.18v2.92h5.27c-.23 1.48-1.69 4.35-5.27 4.35-3.17 0-5.76-2.63-5.76-5.87s2.59-5.87 5.76-5.87c1.81 0 3.02.77 3.71 1.43l2.53-2.44C16.79 4.1 14.69 3.2 12.17 3.2 7.12 3.2 3.04 7.28 3.04 12.5s4.08 9.3 9.13 9.3c5.27 0 8.77-3.7 8.77-8.92 0-.6-.06-1.06-.15-1.78z"
                  />
                </svg>
                {tr("page.login.continueGoogle")}
              </Button>
            </div>
          ) : null}

          {showApiKeyLogin ? (
            <form onSubmit={(event) => void submitApiKey(event)} className="space-y-3">
              {showGoogleButton ? (
                <div className="flex items-center justify-center gap-2 pt-1 data-label">
                  <span className="h-px flex-1 bg-border/60" />
                  {tr("page.login.accessKeyDivider")}
                  <span className="h-px flex-1 bg-border/60" />
                </div>
              ) : null}

              <div className="space-y-2 pb-1">
                <label htmlFor="api-key" className="block text-xs font-medium">
                  {tr("page.login.apiKey")}
                </label>
                <input
                  ref={apiKeyInputRef}
                  id="api-key"
                  name="apiKey"
                  type="password"
                  dir={apiKey ? "ltr" : "auto"}
                  autoComplete="current-password"
                  spellCheck={false}
                  aria-invalid={Boolean(error) || undefined}
                  aria-describedby={error ? "api-key-error" : undefined}
                  value={apiKey}
                  onChange={(event) => {
                    setApiKey(event.target.value);
                    if (errorState) setErrorState(null);
                  }}
                  placeholder={tr("page.login.placeholder")}
                  className="w-full rounded-[10px] border border-input bg-input-bg px-3.5 py-2.5 font-mono text-sm text-foreground shadow-(--shadow-input) transition-colors hover:border-border-hover placeholder:text-text-muted focus-visible:border-ring focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35"
                />
                {error ? (
                  <p id="api-key-error" role="alert" className="text-xs text-destructive">
                    {error}
                  </p>
                ) : null}
              </div>

              {bff.enabled && bff.turnstileSiteKey ? (
                <TurnstileWidget
                  siteKey={bff.turnstileSiteKey}
                  lang={lang}
                  resetNonce={turnstileResetNonce}
                  onToken={setTurnstileToken}
                />
              ) : null}

              <Button
                type="submit"
                size="lg"
                variant={showGoogleButton ? "outline" : "default"}
                disabled={
                  submitting || (Boolean(bff.enabled && bff.turnstileSiteKey) && !turnstileToken)
                }
                className="flex w-full items-center justify-center gap-2.5 py-3 text-sm font-medium transition-colors"
              >
                {submitting ? (
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                ) : (
                  <KeyRound className="h-4 w-4" aria-hidden="true" />
                )}
                {tr("page.login.submit")}
              </Button>
            </form>
          ) : null}
        </div>

        <div className="mt-5 flex flex-wrap items-center justify-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
          <Link
            to={defaultRedirect as "/"}
            className="inline-flex min-h-6 items-center py-0.5 hover:text-foreground hover:underline"
          >
            {tr("nav.home")}
          </Link>
          {billingVisible ? (
            <Link
              to="/pricing"
              className="inline-flex min-h-6 items-center py-0.5 hover:text-foreground hover:underline"
            >
              {tr("nav.pricing")}
            </Link>
          ) : null}
          <Link
            to="/privacy"
            className="inline-flex min-h-6 items-center py-0.5 hover:text-foreground hover:underline"
          >
            {tr("nav.privacy")}
          </Link>
          <Link
            to="/terms"
            className="inline-flex min-h-6 items-center py-0.5 hover:text-foreground hover:underline"
          >
            {tr("nav.terms")}
          </Link>
        </div>
      </main>
    </div>
  );
}
