import { createFileRoute } from "@tanstack/react-router";
import { useCallback, useState, useSyncExternalStore } from "react";
import {
  Key,
  Server,
  HardDrive,
  Globe2,
  Bell,
  Loader2,
  CheckCircle2,
  AlertTriangle,
  PlugZap,
  FlaskConical,
} from "lucide-react";
import { Topbar } from "@/components/app-shell";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { apiKeyStore, clearApiKey, maskApiKey, setApiKey } from "@/lib/api-key-store";
import { describeApiError, getApiBaseUrl, isApiBaseUrlConfigured } from "@/lib/api-client";
import { fetchHealthz, fetchMetrics, fetchReadyz, type ProbeResult } from "@/lib/health-api";
import { Switch } from "@/components/ui/switch";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Label } from "@/components/ui/label";
import {
  MOCK_PRESETS,
  applyMockPreset,
  getMockConfig,
  mockConfigStore,
  resetMockConfig,
  setMockConfig,
  type MockPresetName,
} from "@/lib/mock/mock-config";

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
  return (
    <>
      <Topbar title="Settings" subtitle="Account, storage, and console preferences" />

      <div className="mx-auto max-w-4xl space-y-6 p-6">
        <Section eyebrow="auth" title="API key & connection" icon={<Key className="h-4 w-4" />}>
          <ApiKeyPanel />
        </Section>

        <Section eyebrow="dev" title="Mock API" icon={<FlaskConical className="h-4 w-4" />}>
          <MockApiPanel />
        </Section>

        <Section eyebrow="storage" title="Storage backend" icon={<HardDrive className="h-4 w-4" />}>
          <div className="grid gap-3 sm:grid-cols-3">
            {[
              {
                id: "local",
                label: "Local disk",
                desc: "Fastest. Playback & export supported.",
                active: true,
              },
              {
                id: "s3",
                label: "S3-compatible",
                desc: "AWS · R2 · MinIO. Signed URLs.",
                active: false,
              },
              { id: "tg", label: "Telegram", desc: "Private channel offload.", active: false },
            ].map((s) => (
              <label
                key={s.id}
                className={`cursor-pointer rounded-md border p-3 transition ${s.active ? "border-primary bg-primary/5" : "border-border bg-surface-2/40 hover:border-primary/40"}`}
              >
                <div className="flex items-center justify-between">
                  <span className="font-medium">{s.label}</span>
                  <input
                    type="radio"
                    name="storage"
                    defaultChecked={s.active}
                    className="accent-primary"
                  />
                </div>
                <div className="mt-1 text-xs text-muted-foreground">{s.desc}</div>
              </label>
            ))}
          </div>
          <div className="mt-4 space-y-2">
            <Label>Local path</Label>
            <Input
              defaultValue="/var/lib/streamkeeper/recordings"
              className="font-mono bg-surface"
            />
          </div>
        </Section>

        <Section eyebrow="poller" title="Defaults" icon={<Server className="h-4 w-4" />}>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label>Default quality</Label>
              <Select defaultValue="source">
                <SelectTrigger className="bg-surface">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="source">source</SelectItem>
                  <SelectItem value="1080p">1080p</SelectItem>
                  <SelectItem value="720p">720p</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label>Default check interval</Label>
              <Select defaultValue="60">
                <SelectTrigger className="bg-surface">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="30">30s</SelectItem>
                  <SelectItem value="60">60s</SelectItem>
                  <SelectItem value="120">2m</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
        </Section>

        <Section eyebrow="i18n" title="Language" icon={<Globe2 className="h-4 w-4" />}>
          <Select defaultValue="vi">
            <SelectTrigger className="w-full sm:w-[240px] bg-surface">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="vi">Tiếng Việt</SelectItem>
              <SelectItem value="en">English</SelectItem>
            </SelectContent>
          </Select>
          <p className="mt-2 text-xs text-muted-foreground">
            Sent via <span className="font-mono">?lang</span> query or{" "}
            <span className="font-mono">Accept-Language</span> header.
          </p>
        </Section>

        <Section eyebrow="notify" title="Notifications" icon={<Bell className="h-4 w-4" />}>
          {[
            {
              label: "Target went live",
              desc: "Push an event when any tracked creator starts broadcasting",
            },
            { label: "Recording completed", desc: "Notify me when postprocess finishes" },
            { label: "Recording failed", desc: "Notify me when a session errors out" },
          ].map((row, i) => (
            <div
              key={row.label}
              className="flex items-center justify-between border-t border-border py-3 first:border-t-0 first:pt-0"
            >
              <div>
                <div className="text-sm font-medium">{row.label}</div>
                <div className="text-xs text-muted-foreground">{row.desc}</div>
              </div>
              <Switch defaultChecked={i < 2} />
            </div>
          ))}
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
                <span aria-label="API key is hidden" className="font-mono">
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

/* -------------------------------------------------------------------------- */
/* Mock API controls (latency + random failures)                               */
/* -------------------------------------------------------------------------- */

function MockApiPanel() {
  const config = useSyncExternalStore(
    mockConfigStore.subscribe,
    mockConfigStore.getSnapshot,
    mockConfigStore.getServerSnapshot,
  );

  const presetNames = Object.keys(MOCK_PRESETS) as MockPresetName[];

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        Mọi màn hình đều gọi qua lớp repository. Khi bật mock, repository trả dữ liệu giả có{" "}
        <strong>độ trễ mạng</strong> và <strong>lỗi ngẫu nhiên</strong> để bạn thử ngay
        loading/error state. Tắt mock là chuyển sang backend thật, UI không phải sửa gì.
      </p>

      <div className="flex items-center justify-between rounded-md border border-border bg-surface-2/40 px-3 py-2">
        <div>
          <div className="text-sm font-medium">Dùng mock API</div>
          <div className="text-xs text-muted-foreground">
            Mặc định lấy từ <span className="font-mono">VITE_USE_MOCK_API</span>.
          </div>
        </div>
        <Switch
          checked={config.enabled}
          onCheckedChange={(enabled) => setMockConfig({ enabled })}
        />
      </div>

      <div className="flex flex-wrap gap-2">
        {presetNames.map((name) => (
          <Button key={name} size="sm" variant="outline" onClick={() => applyMockPreset(name)}>
            {name}
          </Button>
        ))}
        <Button size="sm" variant="ghost" onClick={resetMockConfig}>
          reset
        </Button>
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <SliderRow
          label="Độ trễ tối thiểu"
          value={config.minLatencyMs}
          max={4000}
          step={50}
          suffix="ms"
          onChange={(minLatencyMs) => setMockConfig({ minLatencyMs })}
        />
        <SliderRow
          label="Độ trễ tối đa"
          value={config.maxLatencyMs}
          max={8000}
          step={50}
          suffix="ms"
          onChange={(maxLatencyMs) => setMockConfig({ maxLatencyMs })}
        />
        <SliderRow
          label="Tỉ lệ lỗi ngẫu nhiên"
          value={Math.round(config.errorRate * 100)}
          max={100}
          step={5}
          suffix="%"
          onChange={(pct) => setMockConfig({ errorRate: pct / 100 })}
        />
        <div className="space-y-1.5">
          <Label>Ép mã lỗi</Label>
          <Select
            value={config.forceStatus ? String(config.forceStatus) : "none"}
            onValueChange={(v) => setMockConfig({ forceStatus: v === "none" ? null : Number(v) })}
          >
            <SelectTrigger className="bg-surface">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="none">không ép</SelectItem>
              <SelectItem value="401">401 Unauthorized</SelectItem>
              <SelectItem value="403">403 Forbidden</SelectItem>
              <SelectItem value="404">404 Not Found</SelectItem>
              <SelectItem value="422">422 Validation</SelectItem>
              <SelectItem value="429">429 Too Many Requests</SelectItem>
              <SelectItem value="500">500 Server Error</SelectItem>
            </SelectContent>
          </Select>
        </div>
      </div>

      <div className="flex items-center justify-between border-t border-border pt-3">
        <div>
          <div className="text-sm font-medium">Giả lập mất mạng</div>
          <div className="text-xs text-muted-foreground">
            Mọi request ném lỗi transport như khi offline / CORS chặn.
          </div>
        </div>
        <Switch
          checked={config.forceNetworkError}
          onCheckedChange={(forceNetworkError) => setMockConfig({ forceNetworkError })}
        />
      </div>

      <div className="rounded-md border border-border bg-surface-2/40 px-3 py-2 font-mono text-[11px] text-muted-foreground">
        {JSON.stringify(getMockConfig())}
      </div>
    </div>
  );
}

function SliderRow({
  label,
  value,
  max,
  step,
  suffix,
  onChange,
}: {
  label: string;
  value: number;
  max: number;
  step: number;
  suffix: string;
  onChange: (value: number) => void;
}) {
  return (
    <div className="space-y-1.5">
      <div className="flex items-baseline justify-between">
        <Label>{label}</Label>
        <span className="font-mono text-[11px] text-muted-foreground">
          {value}
          {suffix}
        </span>
      </div>
      <input
        type="range"
        min={0}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="w-full accent-primary"
        aria-label={label}
      />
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
