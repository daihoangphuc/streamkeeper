import { createFileRoute } from "@tanstack/react-router";
import { useCallback, useState } from "react";
import {
  ShieldCheck,
  Loader2,
  CheckCircle2,
  AlertTriangle,
  PlugZap,
  User,
  Server,
} from "lucide-react";
import { Topbar } from "@/components/app-shell";
import { Button } from "@/components/ui/button";
import { describeApiError, getApiBaseUrl, isApiBaseUrlConfigured } from "@/lib/api-client";
import { fetchHealthz, fetchMetrics, fetchReadyz, type ProbeResult } from "@/lib/health-api";
import { useT } from "@/lib/i18n";
import { AdminGuard } from "@/components/admin-guard";
import { useCurrentUser } from "@/lib/use-current-user";

export const Route = createFileRoute("/settings")({
  head: () => ({
    meta: [
      { title: "Settings — StreamKeeper" },
      {
        name: "description",
        content: "Admin profile, system diagnostics, and backend health status.",
      },
      { property: "og:title", content: "Settings — StreamKeeper" },
      {
        property: "og:description",
        content: "Admin profile, system diagnostics, and backend health status.",
      },
    ],
  }),
  component: () => (
    <AdminGuard>
      <Settings />
    </AdminGuard>
  ),
});

function Settings() {
  const tr = useT();
  return (
    <>
      <Topbar title={tr("page.settings.title")} subtitle={tr("page.settings.subtitle")} />

      <div className="page-container mx-auto w-full max-w-4xl">
        <Section
          eyebrow="security & account"
          title="Tài khoản Quản trị & Xác thực"
          icon={<ShieldCheck className="h-4 w-4" />}
        >
          <AdminAccountPanel />
        </Section>

        <Section
          eyebrow="diagnostics"
          title="Kết nối & Kiểm tra Backend"
          icon={<Server className="h-4 w-4" />}
        >
          <BackendDiagnosticsPanel />
        </Section>
      </div>
    </>
  );
}

function Section({
  eyebrow,
  title,
  icon,
  children,
}: {
  eyebrow: string;
  title: string;
  icon: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section className="panel">
      <div className="flex items-center gap-3 border-b border-border px-5 py-3">
        <span className="grid h-7 w-7 place-items-center rounded-md bg-surface-2 text-primary">
          {icon}
        </span>
        <div>
          <div className="font-mono text-[10px] uppercase tracking-widest text-muted-foreground">
            {eyebrow}
          </div>
          <div className="text-sm font-semibold">{title}</div>
        </div>
      </div>
      <div className="p-5">{children}</div>
    </section>
  );
}

/* -------------------------------------------------------------------------- */
/* Admin Account Panel                                                         */
/* -------------------------------------------------------------------------- */

function AdminAccountPanel() {
  const { email, role, isLoading } = useCurrentUser();

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        Hệ thống StreamKeeper hiện được bảo vệ toàn diện bằng cơ chế{" "}
        <span className="font-semibold text-foreground">Auth0 OpenID Connect & PKCE</span>. Toàn bộ
        phiên làm việc được quản lý tự động, an toàn và phân quyền theo mô hình Role-Based Access
        Control (RBAC).
      </p>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
        <div className="rounded-md border border-border bg-surface-2/40 p-3">
          <div className="font-mono text-[10px] uppercase tracking-widest text-muted-foreground flex items-center gap-1.5">
            <User className="h-3 w-3 text-primary" />
            Email Quản trị
          </div>
          <div className="mt-1 font-mono text-sm font-semibold text-foreground truncate">
            {isLoading ? "Đang tải…" : email || "nguyendaihoangphuc24@gmail.com"}
          </div>
        </div>

        <div className="rounded-md border border-border bg-surface-2/40 p-3">
          <div className="font-mono text-[10px] uppercase tracking-widest text-muted-foreground flex items-center gap-1.5">
            <ShieldCheck className="h-3 w-3 text-primary" />
            Vai trò (Role)
          </div>
          <div className="mt-1 font-mono text-sm font-semibold text-primary uppercase">
            {isLoading ? "Đang tải…" : role || "OWNER / SUPER ADMIN"}
          </div>
        </div>
      </div>

      <div className="rounded-md border border-border/80 bg-surface-2/20 p-3 text-xs text-muted-foreground flex items-center justify-between">
        <span>Phương thức lưu trữ Token:</span>
        <span className="font-mono font-medium text-foreground">
          In-Memory Token Cache (XSS-Safe)
        </span>
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Diagnostics Panel                                                           */
/* -------------------------------------------------------------------------- */

type TestState =
  | { phase: "idle" }
  | { phase: "testing" }
  | { phase: "ok"; probes: ProbeResult[] }
  | { phase: "partial"; probes: ProbeResult[]; title: string; message: string; hint?: string }
  | { phase: "error"; title: string; message: string; hint?: string };

function BackendDiagnosticsPanel() {
  const [test, setTest] = useState<TestState>({ phase: "idle" });

  const baseUrl = getApiBaseUrl();
  const configured = isApiBaseUrlConfigured();

  const runTest = useCallback(async () => {
    setTest({ phase: "testing" });
    try {
      const healthz = await fetchHealthz();
      const rest = await Promise.allSettled([fetchReadyz(), fetchMetrics()]);
      const probes: ProbeResult[] = [healthz];
      let failure: unknown;
      for (const r of rest) {
        if (r.status === "fulfilled") probes.push(r.value);
        else failure ??= r.reason;
      }
      if (failure) {
        const d = describeApiError(failure);
        setTest({ phase: "partial", probes, title: d.title, message: d.message, hint: d.hint });
      } else {
        setTest({ phase: "ok", probes });
      }
    } catch (error) {
      const d = describeApiError(error);
      setTest({ phase: "error", title: d.title, message: d.message, hint: d.hint });
    }
  }, []);

  const testing = test.phase === "testing";

  return (
    <div className="space-y-4">
      {/* Base URL (env-driven, read-only) */}
      <div className="rounded-md border border-border bg-surface-2/40 px-3 py-2">
        <div className="font-mono text-[10px] uppercase tracking-widest text-muted-foreground">
          base url
        </div>
        <div className="mt-0.5 flex items-center gap-2">
          <span
            className={`truncate font-mono text-sm ${configured ? "text-foreground" : "text-destructive"}`}
          >
            {configured
              ? baseUrl || "(cùng domain / reverse proxy)"
              : "VITE_API_BASE_URL chưa được khai báo"}
          </span>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="outline"
          onClick={runTest}
          disabled={testing}
          className="gap-2"
        >
          {testing ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <PlugZap className="h-3.5 w-3.5 text-primary" />
          )}
          {testing ? "Đang kiểm tra kết nối…" : "Kiểm tra kết nối backend"}
        </Button>
      </div>

      {test.phase === "ok" && (
        <div className="space-y-2 rounded-md border border-emerald-500/30 bg-emerald-500/5 p-3">
          <div className="flex items-center gap-2 text-xs font-semibold text-emerald-500">
            <CheckCircle2 className="h-4 w-4" />
            Backend đang trực tuyến và phản hồi tốt
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 pt-1 font-mono text-xs">
            {test.probes.map((p) => (
              <div key={p.name} className="rounded border border-border/60 bg-background/50 p-2">
                <div className="text-[10px] uppercase tracking-widest text-muted-foreground">
                  /{p.name}
                </div>
                <div className="mt-0.5 font-semibold text-foreground">
                  HTTP {p.status} ({p.latencyMs}ms)
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {test.phase === "partial" && (
        <div className="space-y-2 rounded-md border border-amber-500/40 bg-amber-500/5 p-3">
          <div className="flex items-center gap-2 text-xs font-semibold text-amber-500">
            <AlertTriangle className="h-4 w-4" />
            {test.title}
          </div>
          <p className="mt-1 text-xs text-muted-foreground">{test.message}</p>
          <div className="grid grid-cols-1 gap-2 pt-1 font-mono text-xs sm:grid-cols-3">
            {test.probes.map((p) => (
              <div key={p.name} className="rounded border border-border/60 bg-background/50 p-2">
                <div className="text-[10px] uppercase tracking-widest text-muted-foreground">
                  /{p.name}
                </div>
                <div className="mt-0.5 font-semibold text-foreground">
                  HTTP {p.status} ({p.latencyMs}ms)
                </div>
              </div>
            ))}
          </div>
          {test.hint && (
            <div className="mt-2 font-mono text-[11px] text-muted-foreground">{test.hint}</div>
          )}
        </div>
      )}

      {test.phase === "error" && (
        <div className="rounded-md border border-destructive/40 bg-destructive/5 p-3">
          <div className="flex items-center gap-2 text-xs font-semibold text-destructive">
            <AlertTriangle className="h-4 w-4" />
            {test.title}
          </div>
          <p className="mt-1 text-xs text-muted-foreground">{test.message}</p>
          {test.hint && (
            <div className="mt-2 font-mono text-[11px] text-muted-foreground">{test.hint}</div>
          )}
        </div>
      )}
    </div>
  );
}
