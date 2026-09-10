import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useEffect, useMemo } from "react";
import { Loader2, Lock, ShieldCheck, Signal } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ThemeToggle } from "@/components/user-menu";
import { isApiBaseUrlConfigured } from "@/lib/api-client";
import { isAuth0Configured, useAuth0 } from "@/lib/auth0";
import { useT } from "@/lib/i18n";

export const Route = createFileRoute("/login")({
  head: () => ({
    meta: [{ title: "Đăng nhập — StreamKeeper" }, { name: "robots", content: "noindex" }],
  }),
  component: Login,
});

function Login() {
  const tr = useT();
  const navigate = useNavigate();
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

  // Đã Auth0 authenticated thì tự động vào console.
  useEffect(() => {
    if (auth0Authenticated && !reason) {
      void navigate({ to: redirect, replace: true });
    }
  }, [auth0Authenticated, navigate, reason, redirect]);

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
            <div className="font-mono text-[10px] uppercase tracking-widest text-muted-foreground">
              broadcast console
            </div>
          </div>
        </div>

        <div className="panel space-y-5 p-6 sm:p-8">
          <div>
            <h1 className="text-xl font-bold tracking-tight">Đăng nhập hệ thống</h1>
            <p className="mt-1 text-xs text-muted-foreground">
              Xác thực tài khoản của bạn để truy cập bảng điều khiển StreamKeeper.
            </p>
          </div>

          {reason === "unauthorized" ? (
            <div className="rounded-md border border-warn/40 bg-warn/10 px-3.5 py-2.5 text-xs text-muted-foreground">
              Phiên làm việc đã hết hạn hoặc không có quyền truy cập. Vui lòng đăng nhập lại.
            </div>
          ) : null}

          {!isApiBaseUrlConfigured() ? (
            <div className="rounded-md border border-destructive/40 bg-destructive/5 px-3.5 py-2.5 text-xs text-muted-foreground">
              {tr("page.login.missingEnv")}
            </div>
          ) : null}

          <div className="space-y-3 pt-2">
            <Button
              type="button"
              size="lg"
              disabled={auth0Loading || !auth0Configured}
              onClick={() => auth0Login?.()}
              className="w-full flex items-center justify-center gap-2.5 font-medium py-3 text-sm shadow-sm transition-all"
            >
              {auth0Loading ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <ShieldCheck className="h-4 w-4" />
              )}
              Đăng nhập với Auth0 (SSO / Google)
            </Button>
          </div>

          <div className="pt-2 border-t border-border/60 flex items-center justify-center gap-2 text-muted-foreground">
            <Lock className="h-3.5 w-3.5" />
            <span className="font-mono text-[10.5px] uppercase tracking-wider">
              Xác thực OpenID Connect & RBAC
            </span>
          </div>
        </div>

        <p className="mt-4 text-center font-mono text-[10px] uppercase tracking-widest text-muted-foreground">
          StreamKeeper • Secure Broadcast Recording
        </p>
      </div>
    </div>
  );
}
