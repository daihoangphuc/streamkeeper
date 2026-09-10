import { createFileRoute } from "@tanstack/react-router";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { Key, Loader2, CheckCircle2, AlertTriangle, PlugZap, Database, Send, ExternalLink, Sparkles } from "lucide-react";
import { Topbar } from "@/components/app-shell";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { apiKeyStore, clearApiKey, maskApiKey, setApiKey } from "@/lib/api-key-store";
import { describeApiError, getApiBaseUrl, isApiBaseUrlConfigured } from "@/lib/api-client";
import { fetchHealthz, fetchMetrics, fetchReadyz, type ProbeResult } from "@/lib/health-api";
import { useT } from "@/lib/i18n";
import {
  fetchUserStorageSettings,
  saveUserStorageSettings,
  testUserStorage,
  autoCreateUserStorageChannel,
  type UserStorageSettings,
  type AutoCreateResult,
} from "@/lib/user-storage-api";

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
  component: Settings,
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

        <Section
          eyebrow="storage"
          title="Kho lưu trữ Telegram (BYOS & Multi-Bot Pool)"
          icon={<Database className="h-4 w-4" />}
        >
          <TelegramStoragePanel />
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

/* -------------------------------------------------------------------------- */
/* Telegram Storage Panel (BYOS & Multi-Bot Pool)                            */
/* -------------------------------------------------------------------------- */

function TelegramStoragePanel() {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [autoCreating, setAutoCreating] = useState(false);

  const [settings, setSettings] = useState<UserStorageSettings | null>(null);
  const [chatIdDraft, setChatIdDraft] = useState("");
  const [botTokenDraft, setBotTokenDraft] = useState("");

  const [autoCreateResult, setAutoCreateResult] = useState<AutoCreateResult | null>(null);
  const [feedback, setFeedback] = useState<{ type: "success" | "error"; message: string } | null>(null);

  const loadSettings = useCallback(async () => {
    try {
      setLoading(true);
      const data = await fetchUserStorageSettings();
      setSettings(data);
      setChatIdDraft(data.telegram_chat_id || "");
    } catch (e: any) {
      setFeedback({ type: "error", message: e?.message || "Không thể tải cấu hình lưu trữ cá nhân" });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadSettings();
  }, [loadSettings]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      setSaving(true);
      setFeedback(null);
      const updated = await saveUserStorageSettings({
        telegram_chat_id: chatIdDraft.trim() || null,
        telegram_bot_token: botTokenDraft.trim() || undefined,
      });
      setSettings(updated);
      setFeedback({ type: "success", message: "Đã lưu cài đặt kho lưu trữ thành công!" });
    } catch (e: any) {
      setFeedback({ type: "error", message: e?.message || "Lỗi khi lưu cài đặt" });
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async () => {
    try {
      setTesting(true);
      setFeedback(null);
      const res = await testUserStorage({
        telegram_chat_id: chatIdDraft.trim() || undefined,
        telegram_bot_token: botTokenDraft.trim() || undefined,
      });
      if (res.ok) {
        setFeedback({
          type: "success",
          message: `Kết nối thành công tới kênh "${res.title}" (ID: ${res.chat_id}). Bot có đầy đủ quyền đăng video!`,
        });
      } else {
        setFeedback({
          type: "error",
          message: res.error || "Không thể kết nối tới kênh Telegram",
        });
      }
    } catch (e: any) {
      setFeedback({ type: "error", message: e?.message || "Lỗi kiểm tra kết nối" });
    } finally {
      setTesting(false);
    }
  };

  const handleAutoCreate = async () => {
    try {
      setAutoCreating(true);
      setAutoCreateResult(null);
      setFeedback(null);
      const res = await autoCreateUserStorageChannel();
      setAutoCreateResult(res);
      if (res.status === "ok" && res.chat_id) {
        setChatIdDraft(res.chat_id);
        setFeedback({
          type: "success",
          message: res.message || "Đã tự động tạo kênh và gán ID thành công!",
        });
        loadSettings();
      }
    } catch (e: any) {
      setFeedback({ type: "error", message: e?.message || "Lỗi tự động tạo kênh" });
    } finally {
      setAutoCreating(false);
    }
  };

  if (loading) {
    return (
      <div className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" />
        Đang tải thông tin lưu trữ...
      </div>
    );
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-surface-2/30 p-3">
        <div className="space-y-1">
          <div className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            Chế độ lưu trữ hiện tại
          </div>
          <div className="flex items-center gap-2 text-sm font-medium">
            {settings?.is_configured ? (
              <span className="flex items-center gap-1.5 text-success">
                <CheckCircle2 className="h-4 w-4" /> Kênh riêng cá nhân (BYOS - Rate Limit độc lập)
              </span>
            ) : (
              <span className="flex items-center gap-1.5 text-amber-500">
                <AlertTriangle className="h-4 w-4" /> Đang dùng kênh chung của hệ thống
              </span>
            )}
          </div>
        </div>
        <div className="rounded border border-border bg-surface-2 px-2.5 py-1 text-xs text-muted-foreground">
          Bot Pool: <strong className="text-foreground">{settings?.bot_pool_size || 1} bots</strong> luân phiên (Round-Robin)
        </div>
      </div>

      <form onSubmit={handleSave} className="space-y-4">
        <div>
          <Label htmlFor="telegram_chat_id" className="text-xs font-medium">
            Telegram Channel / Chat ID
          </Label>
          <div className="mt-1 flex gap-2">
            <Input
              id="telegram_chat_id"
              value={chatIdDraft}
              onChange={(e) => setChatIdDraft(e.target.value)}
              placeholder="-1001234567890 hoặc @your_channel"
              className="font-mono text-sm"
            />
          </div>
          <p className="mt-1 text-[11px] text-muted-foreground">
            ID kênh riêng tư của bạn (bắt đầu bằng -100). Tất cả video live của bạn sẽ được lưu trực tiếp vào đây, không chiếm dung lượng Master.
          </p>
        </div>

        <div>
          <Label htmlFor="telegram_bot_token" className="text-xs font-medium">
            Custom Bot Token (Tuỳ chọn)
          </Label>
          <Input
            id="telegram_bot_token"
            type="password"
            value={botTokenDraft}
            onChange={(e) => setBotTokenDraft(e.target.value)}
            placeholder={settings?.has_custom_bot_token ? "••••••••••••••••••••••••••••••••" : "Để trống để dùng Bot Pool hệ thống"}
            className="mt-1 font-mono text-sm"
          />
          <p className="mt-1 text-[11px] text-muted-foreground">
            Nếu bạn muốn dùng Bot riêng hoàn toàn của bạn. Nếu để trống, hệ thống sẽ tự động điều phối qua Bot Pool để tối ưu tốc độ.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 pt-2">
          <Button type="submit" disabled={saving}>
            {saving ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
            Lưu cài đặt
          </Button>

          <Button type="button" variant="outline" onClick={handleTest} disabled={testing || !chatIdDraft}>
            {testing ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Send className="mr-2 h-4 w-4" />}
            Kiểm tra kết nối
          </Button>

          <Button type="button" variant="secondary" onClick={handleAutoCreate} disabled={autoCreating}>
            {autoCreating ? (
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            ) : (
              <Sparkles className="mr-2 h-4 w-4 text-amber-500" />
            )}
            Tự động tạo kênh / Hướng dẫn
          </Button>
        </div>
      </form>

      {feedback && (
        <div
          className={`rounded-md border p-3 text-xs ${
            feedback.type === "success"
              ? "border-success/40 bg-success/10 text-success"
              : "border-destructive/40 bg-destructive/10 text-destructive"
          }`}
        >
          {feedback.message}
        </div>
      )}

      {autoCreateResult?.deeplink && (
        <div className="space-y-2 rounded-md border border-primary/30 bg-primary/5 p-4 text-xs">
          <div className="font-semibold text-primary">Tạo kênh &amp; Thêm Bot nhanh (1 Chạm):</div>
          <p className="text-muted-foreground leading-relaxed">{autoCreateResult.instructions}</p>
          <div className="pt-2">
            <a
              href={autoCreateResult.deeplink}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground shadow hover:bg-primary/90"
            >
              Mở Telegram để thêm Bot vào Kênh <ExternalLink className="h-3.5 w-3.5" />
            </a>
          </div>
        </div>
      )}
    </div>
  );
}

