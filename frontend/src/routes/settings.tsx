import { createFileRoute } from "@tanstack/react-router";
import { useCallback, useState, useSyncExternalStore } from "react";
import { Key, Loader2, CheckCircle2, AlertTriangle, PlugZap } from "lucide-react";
import { Topbar } from "@/components/app-shell";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { apiKeyStore, clearApiKey, maskApiKey, setApiKey } from "@/lib/api-key-store";
import { describeApiError, getApiBaseUrl, isApiBaseUrlConfigured } from "@/lib/api-client";
import { fetchHealthz, fetchMetrics, fetchReadyz, type ProbeResult } from "@/lib/health-api";
import { useT } from "@/lib/i18n";
import { AdminGuard } from "@/components/admin-guard";

export const Route = createFileRoute("/settings")({
  head: () => ({
    meta: [
      { title: "Settings — StreamKeeper" },
      {
        name: "description",
        content: "API key, storage backend, language, and notification preferences.",
      },
      { property: "og:title", content: "Settings — StreamKeeper" },
      {
        property: "og:description",
        content: "API key, storage backend, language, and notification preferences.",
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

      <div className="mx-auto max-w-4xl space-y-6 p-4 sm:p-6">
        <Section
          eyebrow="auth"
          title={tr("page.settings.apiTitle")}
          icon={<Key className="h-4 w-4" />}
        >
          <ApiKeyPanel />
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
/* API key + connection test                                                   */
/* -------------------------------------------------------------------------- */

type TestState =
  | { phase: "idle" }
  | { phase: "testing" }
  | { phase: "ok"; probes: ProbeResult[] }
  | { phase: "partial"; probes: ProbeResult[]; title: string; message: string; hint?: string }
  | { phase: "error"; title: string; message: string; hint?: string };

function ApiKeyPanel() {
  // SECURITY: the raw key is never hardcoded and never rendered back.
  // Backend doc §2: long-lived secret, SHA-256 hashed server-side, no expiry and
  // no refresh flow; doc §9.8: the API exposes no issue/rotate endpoint.
  const storedKey = useSyncExternalStore(
    apiKeyStore.subscribe,
    apiKeyStore.getSnapshot,
    apiKeyStore.getServerSnapshot,
  );
  const [draft, setDraft] = useState("");
  const [test, setTest] = useState<TestState>({ phase: "idle" });

  const baseUrl = getApiBaseUrl();
  const configured = isApiBaseUrlConfigured();

  const save = useCallback(() => {
    if (!draft.trim()) return;
    setApiKey(draft);
    setDraft("");
    setTest({ phase: "idle" });
  }, [draft]);

  const runTest = useCallback(async () => {
    setTest({ phase: "testing" });
    try {
      // GET /healthz first: it proves base URL + CORS + backend liveness.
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
      <p className="text-sm text-muted-foreground">
        Sent as <span className="font-mono text-foreground">Authorization: Bearer &lt;key&gt;</span>
        . SHA-256 hashed in <span className="font-mono">users.api_key_hash</span>. No expiry and no
        refresh token — rotate with the backend bootstrap tooling to revoke.
      </p>

      {/* Base URL (env-driven, read-only) */}
      <div className="rounded-md border border-border bg-surface-2/40 px-3 py-2">
        <div className="font-mono text-[10px] uppercase tracking-widest text-muted-foreground">
          base url
        </div>
        <div className="mt-0.5 flex items-center gap-2">
          <span
            className={`truncate font-mono text-sm ${configured ? "text-foreground" : "text-destructive"}`}
          >
            {configured ? baseUrl : "VITE_API_BASE_URL chưa được khai báo"}
          </span>
        </div>
        <div className="mt-1 text-xs text-muted-foreground">
          Đọc từ biến môi trường <span className="font-mono">VITE_API_BASE_URL</span> — sửa trong
          file <span className="font-mono">.env</span> rồi khởi động lại dev server.
        </div>
      </div>

      {/* Stored key state */}
      <div className="space-y-2">
        <Label htmlFor="api-key-input">API key</Label>
        <div className="flex flex-col gap-2 sm:flex-row">
          <Input
            id="api-key-input"
            type="password"
            autoComplete="off"
            spellCheck={false}
            placeholder={storedKey ? "Nhập key mới để thay thế" : "sk_…"}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") save();
            }}
            className="font-mono bg-surface"
          />
          <div className="flex gap-2">
            <Button size="sm" onClick={save} disabled={!draft.trim()}>
              Save key
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                clearApiKey();
                setTest({ phase: "idle" });
              }}
              disabled={!storedKey}
            >
              Clear
            </Button>
          </div>
        </div>
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          {storedKey ? (
            <>
              <CheckCircle2 className="h-3.5 w-3.5 text-success" />
              <span>
                Đã lưu trong trình duyệt (localStorage):{" "}
                {/* Chuỗi mask liền một khối không-bẻ-dòng; break-all để không
                    đẩy tràn panel trên màn hình hẹp. */}
                <span aria-label="API key is hidden" className="break-all font-mono">
                  {maskApiKey(storedKey)}
                </span>
              </span>
            </>
          ) : (
            <>
              <AlertTriangle className="h-3.5 w-3.5 text-destructive" />
              <span>Chưa có key — mọi request cần Bearer sẽ bị backend trả 401.</span>
            </>
          )}
        </div>
        <p className="text-xs text-muted-foreground">
          Key chỉ nằm trên máy bạn, không bao giờ được commit vào source hay bundle. Nếu console này
          mở ra public, chuyển sang lưu qua httpOnly cookie ở một BFF nhỏ.
        </p>
      </div>

      {/* Connection test */}
      <div className="border-t border-border pt-4">
        <div className="flex flex-wrap items-center gap-3">
          <Button size="sm" variant="outline" onClick={runTest} disabled={testing || !configured}>
            {testing ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <PlugZap className="h-3.5 w-3.5" />
            )}
            {testing ? "Đang kiểm tra…" : "Kiểm tra kết nối"}
          </Button>
          <span className="font-mono text-[11px] text-muted-foreground">
            GET /healthz · /readyz · /metrics
          </span>
        </div>

        <p className="mt-2 text-xs text-muted-foreground">
          Lưu ý: theo tài liệu §5, ba route Health là <strong>public</strong> — test này xác nhận
          base URL, CORS và backend còn sống, nhưng <strong>không xác thực được API key</strong>.
          Key chỉ được kiểm chứng khi gọi một route Bearer ở bước sau.
        </p>

        {testing && (
          <div className="mt-3 space-y-2" aria-live="polite">
            {[0, 1, 2].map((i) => (
              <div key={i} className="h-9 animate-pulse rounded-md bg-surface-2" />
            ))}
          </div>
        )}

        {(test.phase === "ok" || test.phase === "partial") && (
          <div className="mt-3 space-y-2" aria-live="polite">
            {test.probes.map((p) => (
              <div
                key={p.name}
                className="flex items-center gap-3 rounded-md border border-border bg-surface-2/40 px-3 py-2"
              >
                <CheckCircle2 className="h-4 w-4 shrink-0 text-success" />
                <span className="font-mono text-xs">/{p.name}</span>
                <span className="font-mono text-xs text-muted-foreground">HTTP {p.status}</span>
                <span className="ml-auto font-mono text-xs tabular-nums text-muted-foreground">
                  {p.latencyMs}ms
                </span>
              </div>
            ))}
            {test.phase === "partial" && (
              <ErrorNote title={test.title} message={test.message} hint={test.hint} />
            )}
          </div>
        )}

        {test.phase === "error" && (
          <div className="mt-3" aria-live="assertive">
            <ErrorNote title={test.title} message={test.message} hint={test.hint} />
          </div>
        )}
      </div>
    </div>
  );
}

function ErrorNote({ title, message, hint }: { title: string; message: string; hint?: string }) {
  return (
    <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2">
      <div className="flex items-center gap-2 text-sm font-medium text-destructive">
        <AlertTriangle className="h-4 w-4" />
        {title}
      </div>
      <div className="mt-1 text-xs text-foreground">{message}</div>
      {hint && <div className="mt-1 font-mono text-[11px] text-muted-foreground">{hint}</div>}
    </div>
  );
}


