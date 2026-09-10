import { createFileRoute, redirect, useNavigate } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import { KeyRound, Loader2, ShieldCheck, Signal } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ThemeToggle } from "@/components/user-menu";
import { api, describeApiError, isApiBaseUrlConfigured } from "@/lib/api-client";
import { clearApiKey, getApiKey, setApiKey, apiKeyStore } from "@/lib/api-key-store";
import { purgeGlobalQueryCache } from "@/lib/queries";
import { useT } from "@/lib/i18n";

/**
 * Màn đăng nhập bằng API key.
 *
 * Trước đây người dùng chưa có key sẽ bị đẩy thẳng vào /settings — một trang
 * cấu hình đầy thứ khác — nên cảm giác như bị đá văng chứ không phải đăng nhập.
 * Trang này là cửa vào duy nhất: nhập key -> gọi thử GET /api/v1/targets để xác
 * thực -> chỉ lưu key khi backend thật sự chấp nhận.
 */
import { isAuth0Configured, useAuth0 } from "@/lib/auth0";

export const Route = createFileRoute("/login")({
  beforeLoad: ({ search }) => {
    const key = apiKeyStore.getSnapshot();
    const reason = (search as Record<string, string>)?.reason;
    const redirectUrl = (search as Record<string, string>)?.redirect || "/";
    if (key && !reason && !isAuth0Configured()) {
      throw redirect({ to: redirectUrl });
    }
  },
  head: () => ({
    meta: [{ title: "Đăng nhập — StreamKeeper" }, { name: "robots", content: "noindex" }],
  }),
  component: Login,
});

function Login() {
  const tr = useT();
  const navigate = useNavigate();
  const [key, setKey] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const auth0Configured = isAuth0Configured();

  let auth0Login: (() => Promise<void>) | null = null;
  let auth0Loading = false;
  let auth0Authenticated = false;

  if (auth0Configured) {
    try {
      const auth0 = useAuth0();
      auth0Login = () => auth0.loginWithRedirect();
      auth0Loading = auth0.isLoading;
      auth0Authenticated = auth0.isAuthenticated;
    } catch {
      // Ignore if outside provider
    }
  }

  const params = useMemo(
    () => (typeof window === "undefined" ? null : new URLSearchParams(window.location.search)),
    [],
  );
  const reason = params?.get("reason");
  const redirect = params?.get("redirect") || "/";

  // Đã có key hợp lệ hoặc Auth0 authenticated thì không bắt đăng nhập lại.
  useEffect(() => {
    if ((getApiKey() || auth0Authenticated) && !reason) {
      void navigate({ to: redirect, replace: true });
    }
  }, [auth0Authenticated, navigate, reason, redirect]);

  async function submit(e?: React.FormEvent) {
    e?.preventDefault();
    if (submitting) return;
    const value = key.trim();
    if (!value) return;
    setSubmitting(true);
    setError(null);

    // Lưu tạm để request thử mang theo header Authorization, rồi gỡ ra nếu sai.
    setApiKey(value);
    try {
      await api.get("/api/v1/targets", {
        query: {},
        suppressUnauthorizedRedirect: true,
        timeoutMs: 12_000,
      });
      purgeGlobalQueryCache();
      toast.success(tr("page.login.success"));
      void navigate({ to: redirect, replace: true });
    } catch (err) {
      clearApiKey();
      setError(err);
    } finally {
      setSubmitting(false);
    }
  }

  const described = error ? describeApiError(error) : null;

  return (
    <div className="grid-lines relative min-app-frame flex w-full items-center justify-center overflow-y-auto bg-background px-4 py-10">
      <div className="absolute right-4 top-4">
        <ThemeToggle />
      </div>

      <div className="w-full max-w-sm">
        <div className="mb-6 flex items-center gap-3">
          <div className="relative grid h-10 w-10 place-items-center rounded-md bg-live text-live-foreground">
            <Signal className="h-5 w-5" />
            <span className="pulse-live absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full bg-live" />
          </div>
          <div className="leading-tight">
            <div className="text-base font-bold tracking-tight">StreamKeeper</div>
            <div className="font-mono text-[10px] uppercase tracking-widest text-muted-foreground">
              broadcast console
            </div>
          </div>
        </div>

        <form onSubmit={submit} className="panel space-y-4 p-6">
          <div>
            <h1 className="text-lg font-semibold tracking-tight">{tr("page.login.title")}</h1>
            <p className="mt-1 text-xs text-muted-foreground">
              {tr("page.login.subtitle")} <code className="font-mono">Authorization: Bearer</code>.
            </p>
          </div>

          {auth0Configured ? (
            <div className="space-y-3 pt-1">
              <Button
                type="button"
                variant="outline"
                disabled={auth0Loading}
                onClick={() => auth0Login?.()}
                className="w-full flex items-center justify-center gap-2 border-primary/40 bg-primary/5 hover:bg-primary/10 hover:border-primary transition-all text-foreground font-medium py-2.5"
              >
                {auth0Loading ? (
                  <Loader2 className="h-4 w-4 animate-spin text-primary" />
                ) : (
                  <ShieldCheck className="h-4 w-4 text-primary" />
                )}
                Đăng nhập với Auth0 (SSO / Google)
              </Button>
              <div className="relative flex items-center justify-center">
                <span className="w-full border-t border-border" />
                <span className="absolute bg-card px-2 font-mono text-[10px] uppercase text-muted-foreground">
                  hoặc API Key
                </span>
              </div>
            </div>
          ) : null}

          {reason === "unauthorized" ? (
            <div className="rounded-md border border-warn/40 bg-warn/10 px-3 py-2 text-[11px] text-muted-foreground">
              {tr("page.login.reason")}
            </div>
          ) : null}

          {!isApiBaseUrlConfigured() ? (
            <div className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-[11px] text-muted-foreground">
              {tr("page.login.missingEnv")}
            </div>
          ) : null}

          <div className="space-y-1.5">
            <Label htmlFor="api-key">{tr("page.login.apiKey")}</Label>
            <div className="relative">
              <KeyRound className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                id="api-key"
                type="password"
                autoFocus
                autoComplete="current-password"
                value={key}
                onChange={(e) => setKey(e.target.value)}
                placeholder={tr("page.login.placeholder")}
                className="bg-surface pl-9 font-mono"
              />
            </div>
            <p className="text-[11px] text-muted-foreground">{tr("page.login.help")}</p>
          </div>

          {described ? (
            <div className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2">
              <div className="text-xs font-medium text-destructive">{described.title}</div>
              <div className="mt-0.5 text-[11px] text-muted-foreground">{described.message}</div>
              {described.hint ? (
                <div className="mt-1 font-mono text-[10px] text-muted-foreground">
                  {described.hint}
                </div>
              ) : null}
            </div>
          ) : null}

          <Button type="submit" className="w-full" disabled={submitting || !key.trim()}>
            {submitting ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <ShieldCheck className="h-3.5 w-3.5" />
            )}
            {tr("page.login.submit")}
          </Button>
        </form>

        <p className="mt-4 text-center font-mono text-[10px] uppercase tracking-widest text-muted-foreground">
          {tr("page.login.note")}
        </p>
      </div>
    </div>
  );
}
