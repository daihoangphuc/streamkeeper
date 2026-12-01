import { createFileRoute, Link, useNavigate, useRouterState } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { KeyRound, Loader2, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { LangToggle, ThemeToggle } from "@/components/user-menu";
import { isApiBaseUrlConfigured } from "@/lib/api-client";
import { useAuth0 } from "@/lib/auth0";
import { hasAnyAuthCredential, setApiKeyCredential } from "@/lib/auth-token";
import {
  initBffSession,
  loginBffWithApiKey,
  startBffAuth0Login,
  startBffGoogleLogin,
  useBffSession,
} from "@/lib/bff-auth";
import { useLang, useT } from "@/lib/i18n";
import { purgeGlobalQueryCache } from "@/lib/queries";

export const Route = createFileRoute("/login")({
  head: () => ({
    meta: [{ title: "Đăng nhập — StreamKeeper" }, { name: "robots", content: "noindex" }],
  }),
  component: Login,
});

function sanitizeRedirect(raw: string | null): string {
  if (!raw) return "/dashboard";
  const trimmed = raw.trim();
  if (
    !trimmed.startsWith("/") ||
    trimmed.startsWith("//") ||
    trimmed.startsWith("/\\") ||
    trimmed === "/login" ||
    trimmed.startsWith("/login?")
  ) {
    return "/dashboard";
  }
  return trimmed;
}

function formatCallbackError(raw: string | null, vi: boolean): string | null {
  if (!raw) return null;
  const code = raw.toLowerCase();
  if (code.includes("access_denied") || code.includes("cancelled")) {
    return vi
      ? "Bạn đã huỷ bước xác thực. Vui lòng thử đăng nhập lại."
      : "Authentication was cancelled. Please try signing in again.";
  }
  if (code.includes("unauthorized") || code.includes("forbidden")) {
    return vi
      ? "Tài khoản chưa được cấp quyền truy cập hệ thống."
      : "Your account is not authorized to access this workspace.";
  }
  if (code.includes("state") || code.includes("expired")) {
    return vi
      ? "Phiên xác thực đã hết hạn. Vui lòng thử lại."
      : "The login session expired. Please try again.";
  }
  return vi ? "Đăng nhập không thành công. Vui lòng thử lại." : "Sign-in failed. Please try again.";
}

function Login() {
  const tr = useT();
  const lang = useLang();
  const vi = lang === "vi";
  const navigate = useNavigate();
  const bff = useBffSession();
  const auth0 = useAuth0();
  const auth0Configured = auth0.isConfigured;
  const auth0Login = auth0Configured ? () => auth0.loginWithRedirect() : null;
  const auth0Loading = auth0.isLoading;
  const auth0Authenticated = auth0.isAuthenticated;

  const [apiKey, setApiKey] = useState("");
  const [showApiKeyForm, setShowApiKeyForm] = useState(false);
  const apiKeyInputRef = useRef<HTMLInputElement | null>(null);
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const searchStr = useRouterState({ select: (s) => s.location.searchStr });
  const params = useMemo(() => new URLSearchParams(searchStr), [searchStr]);
  const isRegister = params.get("mode") === "register";
  const reason = params?.get("reason");
  const callbackError = formatCallbackError(params?.get("error") ?? null, vi);
  const redirect = sanitizeRedirect(params?.get("redirect") ?? null);

  useEffect(() => {
    void initBffSession();
  }, []);

  const showGoogleButton = bff.enabled && bff.googleEnabled;
  const showAuth0Button = !showGoogleButton && (bff.enabled ? bff.auth0Enabled : auth0Configured);
  const isAlreadyAuthed = bff.enabled
    ? bff.authenticated
    : auth0Authenticated || hasAnyAuthCredential();

  useEffect(() => {
    if (bff.checked && isAlreadyAuthed && !reason && !callbackError) {
      void navigate({ to: redirect, replace: true });
    }
  }, [bff.checked, callbackError, isAlreadyAuthed, navigate, reason, redirect]);

  async function submitApiKey(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const key = apiKey.trim();
    if (!key) {
      setError(tr("page.login.apiKeyRequired"));
      apiKeyInputRef.current?.focus();
      return;
    }
    setError("");
    setSubmitting(true);
    purgeGlobalQueryCache();
    const currentBff = bff.checked ? bff : await initBffSession();
    if (currentBff.enabled) {
      try {
        await loginBffWithApiKey(key);
        void navigate({ to: redirect, replace: true });
      } catch (err) {
        setError(err instanceof Error ? err.message : tr("page.login.reason"));
        setSubmitting(false);
      }
      return;
    }
    setApiKeyCredential(key);
    void navigate({ to: redirect, replace: true });
  }

  return (
    <div className="grid-lines min-app-frame relative flex w-full items-center justify-center overflow-y-auto bg-background px-4 py-10">
      <div className="absolute right-4 top-4 flex items-center gap-2">
        <LangToggle />
        <ThemeToggle />
      </div>

      <div className="w-full max-w-md">
        <div className="mb-6 flex items-center justify-between">
          <Link
            to="/"
            aria-label="StreamKeeper"
            className="inline-flex items-center rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <img
              src="/logo.svg"
              alt="StreamKeeper"
              width={160}
              height={40}
              className="h-10 w-auto"
            />
          </Link>
        </div>

        <div className="panel space-y-5 p-6 sm:p-8">
          <div>
            <h1 className="text-xl font-bold tracking-tight">
              {isRegister ? (vi ? "Tạo tài khoản" : "Create account") : tr("page.login.title")}
            </h1>
            <p className="mt-1 text-xs text-muted-foreground">
              {isRegister
                ? vi
                  ? "Đăng nhập bằng Google để khởi tạo tài khoản StreamKeeper miễn phí ngay lập tức."
                  : "Sign in with Google to create your free StreamKeeper account instantly."
                : tr("page.login.subtitle")}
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
            <Button
              type="button"
              size="lg"
              onClick={() => startBffGoogleLogin(redirect)}
              className="flex w-full items-center justify-center gap-2.5 py-3 text-sm font-medium transition-colors"
            >
              <svg className="h-4 w-4" viewBox="0 0 24 24" aria-hidden="true">
                <path
                  fill="currentColor"
                  d="M21.35 11.1h-9.18v2.92h5.27c-.23 1.48-1.69 4.35-5.27 4.35-3.17 0-5.76-2.63-5.76-5.87s2.59-5.87 5.76-5.87c1.81 0 3.02.77 3.71 1.43l2.53-2.44C16.79 4.1 14.69 3.2 12.17 3.2 7.12 3.2 3.04 7.28 3.04 12.5s4.08 9.3 9.13 9.3c5.27 0 8.77-3.7 8.77-8.92 0-.6-.06-1.06-.15-1.78z"
                />
              </svg>
              {vi ? "Tiếp tục với Google" : "Continue with Google"}
            </Button>
          ) : null}

          {!showGoogleButton || !isRegister ? (
            <form onSubmit={(event) => void submitApiKey(event)} className="space-y-3">
              <div
                className={`grid transition-[grid-template-rows,opacity] duration-200 ease-out ${
                  !showGoogleButton || showApiKeyForm
                    ? "grid-rows-[1fr] opacity-100"
                    : "pointer-events-none grid-rows-[0fr] opacity-0"
                }`}
                aria-hidden={showGoogleButton && !showApiKeyForm}
              >
                <div className="overflow-hidden">
                  <div className="space-y-2 pb-1">
                    <div className="flex items-center justify-between gap-2">
                      <label htmlFor="api-key" className="block text-xs font-medium">
                        {tr("page.login.apiKey")}
                      </label>
                      {showGoogleButton ? (
                        <button
                          type="button"
                          tabIndex={showApiKeyForm ? 0 : -1}
                          onClick={() => {
                            setShowApiKeyForm(false);
                            setError("");
                          }}
                          className="touch-expand rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          {vi ? "Ẩn" : "Hide"}
                        </button>
                      ) : null}
                    </div>
                    <input
                      ref={apiKeyInputRef}
                      id="api-key"
                      name="apiKey"
                      type="password"
                      tabIndex={!showGoogleButton || showApiKeyForm ? 0 : -1}
                      autoComplete="current-password"
                      spellCheck={false}
                      aria-invalid={Boolean(error) || undefined}
                      aria-describedby={error ? "api-key-error" : undefined}
                      value={apiKey}
                      onChange={(event) => {
                        setApiKey(event.target.value);
                        if (error) setError("");
                      }}
                      placeholder={tr("page.login.placeholder")}
                      className="w-full rounded-md border border-input bg-background px-3 py-2.5 font-mono text-sm transition-colors placeholder:text-muted-foreground/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    />
                    {error ? (
                      <p id="api-key-error" role="alert" className="text-xs text-destructive">
                        {error}
                      </p>
                    ) : null}
                  </div>
                </div>
              </div>

              {showGoogleButton && !showApiKeyForm ? (
                <div className="flex justify-center pt-1">
                  <button
                    type="button"
                    onClick={() => {
                      setShowApiKeyForm(true);
                      window.setTimeout(() => apiKeyInputRef.current?.focus(), 160);
                    }}
                    className="touch-expand rounded px-2 py-1 text-xs text-muted-foreground transition-colors hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {vi ? "Đăng nhập bằng API Key (Quản trị)" : "Sign in with API Key (Admin)"}
                  </button>
                </div>
              ) : (
                <Button
                  type="submit"
                  size="lg"
                  variant={showGoogleButton ? "outline" : "default"}
                  disabled={submitting}
                  className="flex w-full items-center justify-center gap-2.5 py-3 text-sm font-medium transition-colors"
                >
                  {submitting ? (
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                  ) : (
                    <KeyRound className="h-4 w-4" aria-hidden="true" />
                  )}
                  {tr("page.login.submit")}
                </Button>
              )}
            </form>
          ) : null}

          {showAuth0Button ? (
            <>
              <div className="flex items-center justify-center gap-2 data-label">
                <span className="h-px flex-1 bg-border/60" />
                {vi ? "hoặc" : "or"}
                <span className="h-px flex-1 bg-border/60" />
              </div>
              <Button
                type="button"
                size="lg"
                disabled={auth0Loading}
                onClick={() => {
                  void (bff.checked ? Promise.resolve(bff) : initBffSession()).then(
                    (currentBff) => {
                      if (currentBff.enabled) {
                        startBffAuth0Login(redirect);
                        return;
                      }
                      void auth0Login?.();
                    },
                  );
                }}
                className="flex w-full items-center justify-center gap-2.5 py-3 text-sm font-medium transition-colors"
              >
                {auth0Loading ? (
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                ) : (
                  <ShieldCheck className="h-4 w-4" aria-hidden="true" />
                )}
                {vi ? "Đăng nhập với SSO" : "Sign in with SSO"}
              </Button>
            </>
          ) : null}
        </div>

        <div className="mt-5 flex flex-wrap items-center justify-center gap-4 text-xs text-muted-foreground">
          <Link to="/" className="hover:text-foreground hover:underline">
            {vi ? "Trang chủ" : "Home"}
          </Link>
          <Link to="/pricing" className="hover:text-foreground hover:underline">
            {vi ? "Bảng giá" : "Pricing"}
          </Link>
          <Link to="/privacy" className="hover:text-foreground hover:underline">
            {vi ? "Bảo mật" : "Privacy"}
          </Link>
          <Link to="/terms" className="hover:text-foreground hover:underline">
            {vi ? "Điều khoản" : "Terms"}
          </Link>
        </div>
      </div>
    </div>
  );
}
