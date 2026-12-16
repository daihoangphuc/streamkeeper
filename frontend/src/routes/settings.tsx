import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ShieldCheck,
  Loader2,
  CheckCircle2,
  AlertTriangle,
  PlugZap,
  User,
  Server,
  HardDrive,
  Trash2,
} from "lucide-react";
import { Topbar } from "@/components/app-shell";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { lazyToast as toast } from "@/lib/lazy-toast";
import {
  ApiError,
  describeApiError,
  getApiBaseUrl,
  isApiBaseUrlConfigured,
} from "@/lib/api-client";
import {
  fetchAuthProbe,
  fetchHealthz,
  fetchReadyz,
  type ProbeName,
  type ProbeResult,
} from "@/lib/health-api";
import { usersRepository, type UserS3StorageOut } from "@/lib/repositories/users";
import { qk } from "@/lib/queries";
import { useT } from "@/lib/i18n";
import { AdminGuard } from "@/components/admin-guard";
import { useBffSession } from "@/lib/bff-auth";
import { useCurrentUser } from "@/lib/use-current-user";

function SettingsGuard() {
  return (
    <AdminGuard>
      <SettingsPage />
    </AdminGuard>
  );
}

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
  component: SettingsGuard,
});

function SettingsPage() {
  const tr = useT();
  return (
    <>
      <Topbar title={tr("page.settings.title")} subtitle={tr("page.settings.subtitle")} />

      <div className="page-container mx-auto w-full max-w-4xl">
        <Section
          eyebrow="Security & account"
          title="Admin Account & Authentication"
          icon={<ShieldCheck className="h-4 w-4" aria-hidden="true" />}
        >
          <AdminAccountPanel />
        </Section>

        <Section
          eyebrow="External archive"
          title="S3-Compatible External Archive (R2 / B2 / S3)"
          icon={<HardDrive className="h-4 w-4" aria-hidden="true" />}
        >
          <S3ByosArchivePanel />
        </Section>

        <Section
          eyebrow="Diagnostics"
          title="Backend Diagnostics & Probes"
          icon={<Server className="h-4 w-4" aria-hidden="true" />}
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
      <div className="flex items-center gap-3 border-b border-border-subtle px-5 py-3.5">
        <span
          aria-hidden="true"
          className="grid h-8 w-8 place-items-center rounded-xl border border-coral-border bg-coral-soft text-coral-text"
        >
          {icon}
        </span>
        <div>
          <div className="data-label">{eyebrow}</div>
          <h2 className="font-display text-sm font-semibold">{title}</h2>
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
  const { email, role, planTier, maxTargets, isUnlimited, targetsUsed, canExportMp4, isLoading } =
    useCurrentUser();
  const bff = useBffSession();
  const loadingText = "Loading…";

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        StreamKeeper is protected end-to-end by{" "}
        <span className="font-semibold text-foreground">Google OAuth 2.0 (OIDC) & Edge BFF</span>.
        Sessions are managed automatically with Role-Based Access Control (RBAC).
      </p>

      <div className="grid grid-cols-1 gap-3 pt-1 sm:grid-cols-2">
        <div className="panel-raised p-3.5">
          <div className="data-label flex items-center gap-1.5">
            <User className="h-3 w-3 text-primary" aria-hidden="true" />
            Admin Email
          </div>
          <div className="mt-1 truncate font-mono text-sm font-semibold text-foreground">
            {isLoading ? loadingText : email || "—"}
          </div>
        </div>

        <div className="panel-raised p-3.5">
          <div className="data-label flex items-center gap-1.5">
            <ShieldCheck className="h-3 w-3 text-primary" aria-hidden="true" />
            Role
          </div>
          <div className="mt-1 font-mono text-sm font-semibold uppercase text-primary">
            {isLoading ? loadingText : role || "OWNER / SUPER ADMIN"}
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div className="panel-raised p-3.5">
          <div className="data-label">Plan Tier</div>
          <div className="mt-1 font-mono text-sm font-semibold uppercase text-foreground">
            {isLoading ? loadingText : planTier}
          </div>
        </div>
        <div className="panel-raised p-3.5">
          <div className="data-label">Targets Quota</div>
          <div className="mt-1 font-mono text-sm font-semibold tabular-nums text-foreground">
            {isLoading ? loadingText : `${targetsUsed} / ${isUnlimited ? "∞" : maxTargets}`}
          </div>
        </div>
        <div className="panel-raised p-3.5">
          <div className="data-label">MP4 Export</div>
          <div className="mt-1 font-mono text-sm font-semibold text-foreground">
            {isLoading ? loadingText : canExportMp4 ? "Unlocked" : "Locked (Pro+)"}
          </div>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-cobalt-border bg-cobalt-soft/50 p-3 text-xs text-muted-foreground">
        <span>Token Storage:</span>
        <span className="font-mono font-medium text-foreground">
          {bff.enabled
            ? "Edge BFF HttpOnly Cookie (AES-256-GCM · Zero Client Token)"
            : "In-Memory Token Cache (XSS-Safe)"}
        </span>
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Diagnostics Panel                                                           */
/* -------------------------------------------------------------------------- */

type ProbeDisplayItem = {
  name: ProbeName;
  pathLabel: string;
  ok: boolean;
  status?: number;
  latencyMs?: number;
};

type TestState =
  | { phase: "idle" }
  | { phase: "testing" }
  | { phase: "ok"; probes: ProbeDisplayItem[] }
  | {
      phase: "partial";
      probes: ProbeDisplayItem[];
      title: string;
      message: string;
      hint?: string;
    }
  | { phase: "error"; title: string; message: string; hint?: string };

const PROBE_PATH_LABELS: Record<ProbeName, string> = {
  healthz: "/healthz",
  readyz: "/readyz",
  auth: "/api/v1/users/me",
  metrics: "/metrics",
};

function toDisplayItem(
  name: ProbeName,
  settled: PromiseSettledResult<ProbeResult>,
): ProbeDisplayItem {
  if (settled.status === "fulfilled") {
    return {
      name,
      pathLabel: PROBE_PATH_LABELS[name],
      ok: true,
      status: settled.value.status,
      latencyMs: settled.value.latencyMs,
    };
  }
  const err = settled.reason;
  return {
    name,
    pathLabel: PROBE_PATH_LABELS[name],
    ok: false,
    status: err instanceof ApiError ? err.status : undefined,
  };
}

function ProbeCards({ probes }: { probes: ProbeDisplayItem[] }) {
  return (
    <div className="grid grid-cols-1 gap-2 pt-1 font-mono text-xs tabular-nums sm:grid-cols-3">
      {probes.map((p) => (
        <div
          key={p.name}
          className={`rounded border p-2 ${
            p.ok ? "border-border/60 bg-background/50" : "border-destructive/40 bg-destructive/5"
          }`}
        >
          <div className="data-label truncate">{p.pathLabel}</div>
          <div className={`mt-0.5 font-semibold ${p.ok ? "text-foreground" : "text-destructive"}`}>
            {p.ok
              ? `HTTP ${p.status} (${p.latencyMs}ms)`
              : p.status
                ? `HTTP ${p.status}`
                : "Failed"}
          </div>
        </div>
      ))}
    </div>
  );
}

function BackendDiagnosticsPanel() {
  const [test, setTest] = useState<TestState>({ phase: "idle" });

  const baseUrl = getApiBaseUrl();
  const configured = isApiBaseUrlConfigured();

  const runTest = useCallback(async () => {
    setTest({ phase: "testing" });
    const [healthzRes, readyzRes, authRes] = await Promise.allSettled([
      fetchHealthz(),
      fetchReadyz(),
      fetchAuthProbe(),
    ]);
    if (healthzRes.status === "rejected") {
      const d = describeApiError(healthzRes.reason);
      setTest({ phase: "error", title: d.title, message: d.message, hint: d.hint });
      return;
    }
    const probes: ProbeDisplayItem[] = [
      toDisplayItem("healthz", healthzRes),
      toDisplayItem("readyz", readyzRes),
      toDisplayItem("auth", authRes),
    ];
    const failure =
      readyzRes.status === "rejected"
        ? readyzRes.reason
        : authRes.status === "rejected"
          ? authRes.reason
          : undefined;
    if (failure) {
      const d = describeApiError(failure);
      setTest({ phase: "partial", probes, title: d.title, message: d.message, hint: d.hint });
    } else {
      setTest({ phase: "ok", probes });
    }
  }, []);

  const testing = test.phase === "testing";

  return (
    <div className="space-y-4">
      {/* Base URL (env-driven, read-only) */}
      <div className="panel-raised px-3.5 py-2.5">
        <div className="data-label">base url</div>
        <div className="mt-0.5 flex items-center gap-2">
          <span
            className={`truncate font-mono text-sm ${configured ? "text-foreground" : "text-destructive"}`}
          >
            {configured
              ? baseUrl || "(same origin / reverse proxy)"
              : "VITE_API_BASE_URL is not configured"}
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
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          ) : (
            <PlugZap className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
          )}
          {testing ? "Checking connection…" : "Check backend connection"}
        </Button>
      </div>

      <p className="text-[11px] text-muted-foreground">
        Probes /healthz (liveness), /readyz (readiness), and /api/v1/users/me (end-to-end Edge BFF →
        API → DB auth). Public /metrics remains locked at Cloudflare WAF for internal scrapers.
      </p>

      {test.phase === "ok" && (
        <div
          role="status"
          className="space-y-2 rounded-xl border border-status-live-border bg-status-live-soft p-3.5"
        >
          <div className="flex items-center gap-2 text-xs font-semibold text-status-live-text">
            <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
            Backend is online and healthy
          </div>
          <ProbeCards probes={test.probes} />
        </div>
      )}

      {test.phase === "partial" && (
        <div role="status" className="space-y-2 rounded-md border border-warn/40 bg-warn/5 p-3">
          <div className="flex items-center gap-2 text-xs font-semibold text-warn">
            <AlertTriangle className="h-4 w-4" aria-hidden="true" />
            {test.title}
          </div>
          <p className="mt-1 text-xs text-muted-foreground">{test.message}</p>
          <ProbeCards probes={test.probes} />
          {test.hint && (
            <div className="mt-2 font-mono text-[11px] text-muted-foreground">{test.hint}</div>
          )}
        </div>
      )}

      {test.phase === "error" && (
        <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/5 p-3">
          <div className="flex items-center gap-2 text-xs font-semibold text-destructive">
            <AlertTriangle className="h-4 w-4" aria-hidden="true" />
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

/* -------------------------------------------------------------------------- */
/* S3-Compatible External Archive (BYOS) Panel                                */
/* -------------------------------------------------------------------------- */

function S3ByosArchivePanel() {
  const queryClient = useQueryClient();
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [endpointUrl, setEndpointUrl] = useState("");
  const [region, setRegion] = useState("auto");
  const [bucket, setBucket] = useState("");
  const [prefix, setPrefix] = useState("");
  const [accessKeyId, setAccessKeyId] = useState("");
  const [secretAccessKey, setSecretAccessKey] = useState("");
  const [statusMsg, setStatusMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const hydratedRef = useRef(false);

  const s3Query = useQuery<UserS3StorageOut>({
    queryKey: qk.s3Storage(),
    queryFn: () => usersRepository.getS3Storage(),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });

  const stored = s3Query.data ?? null;

  useEffect(() => {
    if (s3Query.data && !hydratedRef.current) {
      hydratedRef.current = true;
      setEndpointUrl(s3Query.data.endpoint_url ?? "");
      setRegion(s3Query.data.region ?? "auto");
      setBucket(s3Query.data.bucket ?? "");
      setPrefix(s3Query.data.prefix ?? "");
    }
  }, [s3Query.data]);

  useEffect(() => {
    if (s3Query.error) {
      setStatusMsg({ kind: "error", text: describeApiError(s3Query.error).message });
    }
  }, [s3Query.error]);

  async function saveConfig(e: React.FormEvent) {
    e.preventDefault();
    if (saving || testing) return;
    setSaving(true);
    setStatusMsg(null);
    try {
      const saved = await usersRepository.updateS3Storage({
        endpoint_url: endpointUrl.trim(),
        region: region.trim() || "auto",
        bucket: bucket.trim(),
        prefix: prefix.trim(),
        access_key_id: accessKeyId.trim() || undefined,
        secret_access_key: secretAccessKey.trim() || undefined,
      });
      queryClient.setQueryData(qk.s3Storage(), saved);
      setAccessKeyId("");
      setSecretAccessKey("");
      const msg = "S3 Archive configuration saved (credentials encrypted at rest).";
      setStatusMsg({ kind: "ok", text: msg });
      toast.success(msg);
    } catch (err) {
      const info = describeApiError(err);
      setStatusMsg({ kind: "error", text: info.message });
      toast.error(info.title, { description: info.message });
    } finally {
      setSaving(false);
    }
  }

  async function runConnectionTest() {
    if (saving || testing) return;
    setTesting(true);
    setStatusMsg(null);
    try {
      const res = await usersRepository.testS3Storage({
        endpoint_url: endpointUrl.trim() || undefined,
        region: region.trim() || undefined,
        bucket: bucket.trim() || undefined,
        prefix: prefix.trim(),
        access_key_id: accessKeyId.trim() || undefined,
        secret_access_key: secretAccessKey.trim() || undefined,
      });
      const msg = `Connection verified for bucket ${res.bucket ?? bucket} (region: ${res.region ?? region}).`;
      setStatusMsg({ kind: "ok", text: msg });
      toast.success(msg);
    } catch (err) {
      const info = describeApiError(err);
      setStatusMsg({ kind: "error", text: info.message });
      toast.error(info.title, { description: info.message });
    } finally {
      setTesting(false);
    }
  }

  async function disconnect() {
    if (saving || testing) return;
    setSaving(true);
    setStatusMsg(null);
    try {
      const cleared = await usersRepository.updateS3Storage({ clear: true });
      queryClient.setQueryData(qk.s3Storage(), cleared);
      setEndpointUrl("");
      setRegion("auto");
      setBucket("");
      setPrefix("");
      setAccessKeyId("");
      setSecretAccessKey("");
      const msg = "S3 Archive disconnected.";
      setStatusMsg({ kind: "ok", text: msg });
      toast.info(msg);
    } catch (err) {
      const info = describeApiError(err);
      setStatusMsg({ kind: "error", text: info.message });
      toast.error(info.title, { description: info.message });
    } finally {
      setSaving(false);
    }
  }

  if (s3Query.isPending && !stored) {
    return <div className="sk-shimmer h-36 rounded-md bg-surface-2" />;
  }

  return (
    <form onSubmit={(e) => void saveConfig(e)} className="space-y-4">
      <p className="text-sm text-muted-foreground">
        Automatically mirror recording metadata and local artifacts to your own S3v4-compatible
        bucket (Cloudflare R2, Backblaze B2, or AWS S3). Open-standard archival with zero vendor
        lock-in and strict HTTPS SSRF protection.
      </p>

      {stored?.configured ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-status-live-border bg-status-live-soft px-3.5 py-2.5 text-xs">
          <div className="flex items-center gap-2 font-medium text-status-live-text">
            <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
            <span>
              Archiving to <span className="font-mono">{stored.bucket}</span>
              {stored.access_key_id_masked ? ` · Key ${stored.access_key_id_masked}` : ""}
            </span>
          </div>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={() => void disconnect()}
            disabled={saving || testing}
            className="text-destructive hover:bg-destructive/10 hover:text-destructive"
          >
            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
            Disconnect
          </Button>
        </div>
      ) : null}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="space-y-1.5 sm:col-span-2">
          <Label htmlFor="s3-endpoint-url">S3 Endpoint URL (HTTPS)</Label>
          <Input
            id="s3-endpoint-url"
            name="endpoint_url"
            type="url"
            autoComplete="off"
            spellCheck={false}
            value={endpointUrl}
            onChange={(e) => setEndpointUrl(e.target.value)}
            placeholder="https://<account>.r2.cloudflarestorage.com or https://s3.us-west-004.backblazeb2.com"
            className="font-mono"
          />
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="s3-bucket">Bucket Name</Label>
          <Input
            id="s3-bucket"
            name="bucket"
            type="text"
            autoComplete="off"
            spellCheck={false}
            value={bucket}
            onChange={(e) => setBucket(e.target.value)}
            placeholder="my-streamkeeper-archive"
            className="font-mono"
          />
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="s3-region">Region</Label>
          <Input
            id="s3-region"
            name="region"
            type="text"
            autoComplete="off"
            spellCheck={false}
            value={region}
            onChange={(e) => setRegion(e.target.value)}
            placeholder="auto"
            className="font-mono"
          />
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="s3-access-key">Access Key ID</Label>
          <Input
            id="s3-access-key"
            name="access_key_id"
            type="text"
            autoComplete="off"
            spellCheck={false}
            value={accessKeyId}
            onChange={(e) => setAccessKeyId(e.target.value)}
            placeholder={
              stored?.access_key_id_masked
                ? `${stored.access_key_id_masked} (leave blank to keep)`
                : "AKIA… / 004…"
            }
            className="font-mono"
          />
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="s3-secret-key">Secret Access Key</Label>
          <Input
            id="s3-secret-key"
            name="secret_access_key"
            type="password"
            autoComplete="new-password"
            spellCheck={false}
            value={secretAccessKey}
            onChange={(e) => setSecretAccessKey(e.target.value)}
            placeholder={stored?.has_secret_key ? "•••••••• (leave blank to keep)" : "••••••••"}
            className="font-mono"
          />
        </div>

        <div className="space-y-1.5 sm:col-span-2">
          <Label htmlFor="s3-prefix">Key Prefix (optional)</Label>
          <Input
            id="s3-prefix"
            name="prefix"
            type="text"
            autoComplete="off"
            spellCheck={false}
            value={prefix}
            onChange={(e) => setPrefix(e.target.value)}
            placeholder="archive/streamkeeper"
            className="font-mono"
          />
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" disabled={saving || testing || !endpointUrl.trim() || !bucket.trim()}>
          {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : null}
          Save S3 config
        </Button>
        <Button
          type="button"
          variant="outline"
          onClick={() => void runConnectionTest()}
          disabled={saving || testing || (!endpointUrl.trim() && !stored?.configured)}
        >
          {testing ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          ) : (
            <PlugZap className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
          )}
          Test connection
        </Button>
      </div>

      {statusMsg ? (
        <div
          role={statusMsg.kind === "error" ? "alert" : "status"}
          className={`rounded-md border px-3 py-2 text-xs ${
            statusMsg.kind === "error"
              ? "border-destructive/40 bg-destructive/5 text-destructive"
              : "border-success/30 bg-success/5 text-success"
          }`}
        >
          {statusMsg.text}
        </div>
      ) : null}
    </form>
  );
}
