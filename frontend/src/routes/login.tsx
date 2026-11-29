import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { KeyRound, Loader2, Lock, ShieldCheck, Signal } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ThemeToggle } from "@/components/user-menu";
import { isApiBaseUrlConfigured } from "@/lib/api-client";
import { useAuth0 } from "@/lib/auth0";
import { hasAnyAuthCredential, setApiKeyCredential } from "@/lib/auth-token";
import {
  initBffSession,
  loginBffWithApiKey,
  startBffAuth0Login,
  useBffSession,
} from "@/lib/bff-auth";
import { useT } from "@/lib/i18n";
import { purgeGlobalQueryCache } from "@/lib/queries";

export const Route = createFileRoute("/login")({
  head: () => ({
    meta: [{ title: "Đăng nhập — StreamKeeper" }, { name: "robots", content: "noindex" }],
  }),
  component: Login,
});

function sanitizeRedirect(raw: string | null): string {
  if (!raw) return "/";
  const trimmed = raw.trim();
  if (
    !trimmed.startsWith("/") ||
    trimmed.startsWith("//") ||
    trimmed.startsWith("/\\") ||
    trimmed === "/login" ||
    trimmed.startsWith("/login?")
  ) {
    return "/";
  }
  return trimmed;
}

function Login() {
  const tr = useT();
  const navigate = useNavigate();
  const bff = useBffSession();
  const auth0 = useAuth0();
  const auth0Configured = auth0.isConfigured;
  const auth0Login = auth0Configured ? () => auth0.loginWithRedirect() : null;
  const auth0Loading = auth0.isLoading;
  const auth0Authenticated = auth0.isAuthenticated;

  const [apiKey, setApiKey] = useState("");
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const params = useMemo(
    () => (typeof window === "undefined" ? null : new URLSearchParams(window.location.search)),
    [],
  );
  const reason = params?.get("reason");
  const callbackError = params?.get("error");
  const redirect = sanitizeRedirect(params?.get("redirect") ?? null);

  useEffect(() => {
    void initBffSession();
  }, []);

  const showAuth0Button = bff.enabled ? bff.auth0Enabled : auth0Configured;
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
    <div className="grid-lines relative min-app-frame flex w-full items-center justify-center overflow-y-auto bg-background px-4 py-10">
      <div className="absolute right-4 top-4">
        <ThemeToggle />
      </div>

      <div className="w-full max-w-md">
        <div className="mb-6 flex items-center gap-3">
          <div className="relative grid h-10 w-10 place-items-center rounded-md bg-live text-live-foreground">
            <Signal className="h-5 w-5" />
            <span className="pulse-live absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full bg-live" />
          </div>
          <div className="leading-tight">
            <div className="text-base font-bold tracking-tight">StreamKeeper</div>
            <div className="data-label">broadcast console</div>
          </div>
        </div>

        <div className="panel space-y-5 p-6 sm:p-8">
          <div>
            <h1 className="text-xl font-bold tracking-tight">{tr("page.login.title")}</h1>
            <p className="mt-1 text-xs text-muted-foreground">{tr("page.login.subtitle")}</p>
          </div>

          {reason === "unauthorized" ? (
            <div className="rounded-md border border-warn/40 bg-warn/10 px-3.5 py-2.5 text-xs text-muted-foreground">
              {tr("page.login.reason")}
            </div>
          ) : null}

          {callbackError ? (
            <div className="rounded-md border border-destructive/40 bg-destructive/5 px-3.5 py-2.5 text-xs text-destructive">
              {callbackError}
            </div>
          ) : null}

          {!isApiBaseUrlConfigured() ? (
            <div className="rounded-md border border-destructive/40 bg-destructive/5 px-3.5 py-2.5 text-xs text-muted-foreground">
              {tr("page.login.missingEnv")}
            </div>
          ) : null}

          <form onSubmit={(event) => void submitApiKey(event)} className="space-y-3 pt-2">
            <label htmlFor="api-key" className="block text-xs font-medium">
              {tr("page.login.apiKey")}
            </label>
            <input
              id="api-key"
              type="password"
              autoComplete="current-password"
              spellCheck={false}
              value={apiKey}
              onChange={(event) => {
                setApiKey(event.target.value);
                if (error) setError("");
              }}
              placeholder={tr("page.login.placeholder")}
              className="w-full rounded-md border border-border bg-background px-3 py-2.5 font-mono text-sm outline-none transition-colors placeholder:text-muted-foreground/60 focus:border-live"
            />
            {error ? <p className="text-xs text-destructive">{error}</p> : null}
            <Button
              type="submit"
              size="lg"
              disabled={submitting}
              className="w-full flex items-center justify-center gap-2.5 font-medium py-3 text-sm transition-colors"
            >
              {submitting ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <KeyRound className="h-4 w-4" />
              )}
              {tr("page.login.submit")}
            </Button>
          </form>

          {showAuth0Button ? (
            <>
              <div className="flex items-center justify-center gap-2 data-label">
                <span className="h-px flex-1 bg-border/60" />
                hoặc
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
                className="w-full flex items-center justify-center gap-2.5 font-medium py-3 text-sm transition-colors"
              >
                {auth0Loading ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <ShieldCheck className="h-4 w-4" />
                )}
                Đăng nhập với Auth0 (SSO / Google)
              </Button>
            </>
          ) : null}

          <div className="pt-2 border-t border-border/60 flex items-center justify-center gap-2 text-muted-foreground">
            <Lock className="h-3.5 w-3.5" />
            <span className="font-mono text-[10.5px]">{tr("page.login.help")}</span>
          </div>
          <p className="text-center text-[11px] text-muted-foreground">{tr("page.login.note")}</p>
        </div>

        <p className="mt-4 text-center font-mono text-[10px] text-muted-foreground">
          Secure broadcast recording
        </p>
      </div>
    </div>
  );
}
