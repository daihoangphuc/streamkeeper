import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import {
  ShieldCheck,
  Zap,
  Plus,
  Trash2,
  CheckCircle2,
  AlertTriangle,
  XCircle,
  Clock,
  Sparkles,
  Layers,
  Eye,
  EyeOff,
} from "lucide-react";
import { useState } from "react";
import { lazyToast as toast } from "@/lib/lazy-toast";

import { AdminGuard } from "@/components/admin-guard";
import { Topbar } from "@/components/app-shell";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { KpiCard } from "@/components/kpi-card";
import { LoadError } from "@/components/load-error";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { api, describeApiError } from "@/lib/api-client";
import { useLang } from "@/lib/i18n";
import { qk } from "@/lib/queries";

function ProxiesGuard() {
  return (
    <AdminGuard>
      <ProxiesPage />
    </AdminGuard>
  );
}

export const Route = createFileRoute("/proxies")({
  head: () => ({
    meta: [{ title: "Proxies & Anti-Bot — StreamKeeper" }, { name: "robots", content: "noindex" }],
  }),
  component: ProxiesGuard,
});

interface ProxyItem {
  url: string;
  protocol: string;
  host: string;
  port: number;
  status: "healthy" | "cooldown" | "dead";
  latency_ms: number;
  success_count: number;
  failure_count: number;
  reputation_score: number;
  is_available: boolean;
  cooldown_remaining_seconds: number;
  last_error: string | null;
  region: string | null;
}

interface ProxyPoolResponse {
  total_count: number;
  available_count: number;
  strategy: string;
  proxies: ProxyItem[];
}

const PROXY_LIST_GRID =
  "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 md:grid-cols-[minmax(0,2.5fr)_90px_130px_100px_110px_100px_68px] md:gap-4";

function maskProxyCredentials(rawUrl: string): { masked: string; hasSecret: boolean } {
  const match = /^([a-z0-9+.-]+:\/\/)([^:@/]+):([^@/]+)@(.+)$/i.exec(rawUrl);
  if (!match) return { masked: rawUrl, hasSecret: false };
  return { masked: `${match[1]}${match[2]}:••••••@${match[4]}`, hasSecret: true };
}

function ProxiesPage() {
  const lang = useLang();
  const vi = lang !== "en";
  const queryClient = useQueryClient();
  const [newProxiesText, setNewProxiesText] = useState("");
  const [addError, setAddError] = useState<string | null>(null);
  const [showAddModal, setShowAddModal] = useState(false);
  const [proxyToRemove, setProxyToRemove] = useState<string | null>(null);
  const [revealedUrls, setRevealedUrls] = useState<Set<string>>(() => new Set());

  const { data, isLoading, error, refetch } = useQuery<ProxyPoolResponse>({
    queryKey: qk.proxies(),
    queryFn: async () => {
      const res = await api.get<ProxyPoolResponse>("/api/v1/proxies");
      return res.data;
    },
    refetchInterval: 15_000,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: false,
    staleTime: 10_000,
  });

  const captchaMutation = useMutation({
    mutationFn: async () => {
      try {
        const res = await api.post<Record<string, unknown>>("/api/v1/captcha/test");
        return res.data;
      } catch (err: unknown) {
        const apiErr = err as { status?: number; message?: string };
        if (apiErr?.status === 400 || apiErr?.status === 404) {
          return {
            status: "not_configured",
            message: vi ? "Chưa cấu hình Captcha Solver" : "Captcha Solver not configured",
          };
        }
        return {
          status: "error",
          message: apiErr?.message || (vi ? "Lỗi kết nối máy chủ" : "Server connection error"),
        };
      }
    },
  });

  const testProxiesMutation = useMutation({
    mutationFn: async () => {
      const res = await api.post<{ total: number; healthy_count: number }>("/api/v1/proxies/test");
      return res.data;
    },
    onSuccess: (res) => {
      toast.success(
        vi
          ? `Đã test ${res.total} proxy (${res.healthy_count} hoạt động tốt)`
          : `Tested ${res.total} proxies (${res.healthy_count} healthy)`,
      );
      void queryClient.invalidateQueries({ queryKey: qk.proxies() });
    },
    onError: (err: unknown) => {
      toast.error(describeApiError(err).message);
    },
  });

  const addProxiesMutation = useMutation({
    mutationFn: async (proxies: string[]) => {
      const res = await api.post<{ added_count: number }>("/api/v1/proxies", { proxies });
      return res.data;
    },
    onSuccess: (res) => {
      toast.success(vi ? `Đã thêm ${res.added_count} proxy` : `Added ${res.added_count} proxies`);
      setNewProxiesText("");
      setAddError(null);
      setShowAddModal(false);
      void queryClient.invalidateQueries({ queryKey: qk.proxies() });
    },
    onError: (err: unknown) => {
      setAddError(describeApiError(err).message);
    },
  });

  const deleteProxyMutation = useMutation({
    mutationFn: async (url: string) => {
      const res = await api.delete<Record<string, unknown>>("/api/v1/proxies", { body: { url } });
      return res.data;
    },
    onSuccess: () => {
      toast.success(vi ? "Đã xóa proxy" : "Proxy removed");
      void queryClient.invalidateQueries({ queryKey: qk.proxies() });
    },
    onError: (err: unknown) => {
      toast.error(describeApiError(err).message);
    },
  });

  const proxies = data?.proxies || [];
  const healthyCount = proxies.filter((p) => p.status === "healthy").length;
  const cooldownCount = proxies.filter((p) => p.status === "cooldown").length;
  const deadCount = proxies.filter((p) => p.status === "dead").length;
  const captchaStatus = captchaMutation.data;

  function toggleRevealUrl(url: string) {
    setRevealedUrls((prev) => {
      const next = new Set(prev);
      if (next.has(url)) next.delete(url);
      else next.add(url);
      return next;
    });
  }

  return (
    <>
      <Topbar
        title="Proxies & Anti-Bot"
        subtitle={`${proxies.length} proxies · ${healthyCount} healthy · ${cooldownCount} cooldown · ${deadCount} dead`}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => captchaMutation.mutate()}
              disabled={captchaMutation.isPending}
            >
              <Sparkles
                className={`h-3.5 w-3.5 text-primary ${captchaMutation.isPending ? "animate-spin" : ""}`}
                aria-hidden="true"
              />
              {vi ? "Kiểm tra Captcha" : "Check Captcha"}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => testProxiesMutation.mutate()}
              disabled={testProxiesMutation.isPending || proxies.length === 0}
            >
              <Zap
                className={`h-3.5 w-3.5 text-warn ${testProxiesMutation.isPending ? "animate-spin" : ""}`}
                aria-hidden="true"
              />
              {vi ? "Kiểm tra Ping" : "Test Ping"}
            </Button>
            <Button
              type="button"
              size="sm"
              onClick={() => {
                setAddError(null);
                setShowAddModal(true);
              }}
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              {vi ? "Thêm Proxy" : "Add Proxy"}
            </Button>
          </div>
        }
      />

      <div className="page-container">
        {/* Overview Cards */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <KpiCard
            label={vi ? "Tổng Proxy Trong Pool" : "Total Proxies"}
            icon={<Layers className="h-4 w-4" />}
            value={data?.total_count || 0}
            note={vi ? "proxy trong danh sách" : "configured proxies"}
            accent="signal"
          />
          <KpiCard
            label={vi ? "Hoạt Động Tốt" : "Healthy & Available"}
            icon={<CheckCircle2 className="h-4 w-4" />}
            value={healthyCount}
            note={vi ? "sẵn sàng định tuyến" : "ready for scraping"}
            accent="success"
          />
          <KpiCard
            label={vi ? "Đang Cooldown (403/429)" : "In Cooldown"}
            icon={<AlertTriangle className="h-4 w-4" />}
            value={cooldownCount}
            note={vi ? "tạm dừng xoay vòng" : "backed off temporarily"}
            accent="warn"
          />
          <KpiCard
            label="Captcha Solver"
            icon={<Sparkles className="h-4 w-4" />}
            value={
              captchaMutation.isPending
                ? vi
                  ? "Đang kiểm…"
                  : "Checking…"
                : captchaStatus?.status === "active"
                  ? String(captchaStatus.provider ?? "Active")
                  : captchaStatus
                    ? vi
                      ? "Chưa bật"
                      : "Inactive"
                    : vi
                      ? "Chưa kiểm"
                      : "On demand"
            }
            note={
              captchaStatus?.status === "active"
                ? `Balance: $${captchaStatus.balance_usd}`
                : captchaStatus
                  ? String(
                      captchaStatus.message ?? (vi ? "Cấu hình trong .env" : "Configure in .env"),
                    )
                  : vi
                    ? "Bấm Check Captcha để kiểm tra"
                    : "Click Check Captcha to probe"
            }
            accent="primary"
          />
        </div>

        {/* Single responsive Proxy Pool list */}
        <section className="panel overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border p-4">
            <h2 className="text-base font-semibold">
              {vi ? "Danh sách Proxy Pool" : "Active Proxy Pool"}
            </h2>
            <span className="font-mono text-xs text-muted-foreground">
              Strategy: {data?.strategy || "least_used"}
            </span>
          </div>

          {error ? (
            <LoadError error={error} onRetry={() => void refetch()} />
          ) : isLoading ? (
            <div className="divide-y divide-border p-4">
              {Array.from({ length: 4 }).map((_, i) => (
                <div key={i} className="flex items-center justify-between gap-4 py-3">
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <div className="sk-shimmer h-4 w-48 max-w-full rounded" />
                    <div className="sk-shimmer h-3 w-32 rounded" />
                  </div>
                  <div className="sk-shimmer h-6 w-20 rounded-full" />
                </div>
              ))}
            </div>
          ) : proxies.length === 0 ? (
            <div className="p-12 text-center text-muted-foreground">
              <ShieldCheck
                className="mx-auto h-12 w-12 text-muted-foreground/40"
                aria-hidden="true"
              />
              <h3 className="mt-4 text-base font-semibold">
                {vi ? "Chưa cấu hình Proxy nào" : "No Proxies configured"}
              </h3>
              <p className="mt-1 text-sm text-muted-foreground">
                {vi
                  ? "Thêm danh sách HTTP / SOCKS5 proxy để kích hoạt cơ chế xoay vòng chống ban IP"
                  : "Add HTTP / SOCKS5 proxies to enable defensive IP rotation"}
              </p>
              <Button
                type="button"
                onClick={() => {
                  setAddError(null);
                  setShowAddModal(true);
                }}
                className="mt-4 gap-2"
              >
                <Plus className="h-4 w-4" aria-hidden="true" />
                {vi ? "Thêm Proxy ngay" : "Add Proxies"}
              </Button>
            </div>
          ) : (
            <div className="sk-fade-in">
              <div
                className={`${PROXY_LIST_GRID} hidden border-b border-border bg-accent/40 px-4 py-2.5 data-label md:grid`}
              >
                <span>Proxy URL</span>
                <span>Protocol</span>
                <span>Status</span>
                <span>Latency</span>
                <span>Score</span>
                <span>Pass / Fail</span>
                <span className="text-right">Action</span>
              </div>
              <div className="divide-y divide-border">
                {proxies.map((p, idx) => {
                  const { masked, hasSecret } = maskProxyCredentials(p.url);
                  const revealed = revealedUrls.has(p.url);
                  const displayUrl = revealed ? p.url : masked;
                  const repRatio = Math.min(1, Math.max(0, p.reputation_score / 100));

                  return (
                    <div
                      key={p.url || idx}
                      style={
                        idx >= 8
                          ? { contentVisibility: "auto", containIntrinsicSize: "auto 68px" }
                          : undefined
                      }
                      className={`${PROXY_LIST_GRID} px-4 py-3 text-xs transition-colors hover:bg-accent/20`}
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <span
                          className="min-w-0 truncate font-mono font-semibold text-foreground"
                          title={displayUrl}
                        >
                          {displayUrl}
                        </span>
                        {hasSecret ? (
                          <button
                            type="button"
                            onClick={() => toggleRevealUrl(p.url)}
                            aria-label={
                              revealed
                                ? vi
                                  ? "Ẩn mật khẩu proxy"
                                  : "Hide proxy credentials"
                                : vi
                                  ? "Hiện mật khẩu proxy"
                                  : "Reveal proxy credentials"
                            }
                            className="touch-44 grid h-7 w-7 shrink-0 place-items-center rounded text-muted-foreground hover:bg-surface-2 hover:text-foreground"
                          >
                            {revealed ? (
                              <EyeOff className="h-3.5 w-3.5" aria-hidden="true" />
                            ) : (
                              <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                            )}
                          </button>
                        ) : null}
                      </div>

                      <div className="flex items-center justify-between md:block">
                        <span className="data-label md:hidden">Protocol</span>
                        <span className="font-mono uppercase text-muted-foreground">
                          {p.protocol}
                        </span>
                      </div>

                      <div className="flex items-center justify-between md:block">
                        <span className="data-label md:hidden">Status</span>
                        <span
                          className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-sans text-[11px] font-medium ${
                            p.status === "healthy"
                              ? "bg-success/10 text-success"
                              : p.status === "cooldown"
                                ? "bg-warn/10 text-warn"
                                : "bg-destructive/10 text-destructive"
                          }`}
                        >
                          {p.status === "healthy" && (
                            <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                          )}
                          {p.status === "cooldown" && (
                            <Clock className="h-3 w-3" aria-hidden="true" />
                          )}
                          {p.status === "dead" && (
                            <XCircle className="h-3 w-3" aria-hidden="true" />
                          )}
                          {p.status}
                          {p.status === "cooldown" && ` (${p.cooldown_remaining_seconds}s)`}
                        </span>
                      </div>

                      <div className="flex items-center justify-between font-mono tabular-nums md:block">
                        <span className="data-label md:hidden">Latency</span>
                        {p.latency_ms > 0 ? (
                          <span
                            className={
                              p.latency_ms < 500
                                ? "font-semibold text-success"
                                : p.latency_ms < 1500
                                  ? "font-semibold text-warn"
                                  : "font-semibold text-destructive"
                            }
                          >
                            {p.latency_ms} ms
                          </span>
                        ) : (
                          <span className="text-muted-foreground">--</span>
                        )}
                      </div>

                      <div className="flex items-center justify-between gap-2 md:justify-start">
                        <span className="data-label md:hidden">Score</span>
                        <div className="flex items-center gap-2">
                          <span className="font-semibold tabular-nums text-foreground">
                            {p.reputation_score}
                          </span>
                          <div className="h-1.5 w-12 overflow-hidden rounded-full bg-accent">
                            <div
                              className="h-full origin-left bg-primary"
                              style={{ transform: `scaleX(${repRatio})` }}
                            />
                          </div>
                        </div>
                      </div>

                      <div className="flex items-center justify-between font-mono tabular-nums text-muted-foreground md:block">
                        <span className="data-label md:hidden">Pass / Fail</span>
                        <span>
                          <span className="font-bold text-success">{p.success_count}</span> /{" "}
                          <span className="font-bold text-destructive">{p.failure_count}</span>
                        </span>
                      </div>

                      <div className="flex justify-end max-md:col-start-2 max-md:row-start-1">
                        <Button
                          type="button"
                          variant="ghost"
                          size="iconSm"
                          onClick={() => setProxyToRemove(p.url)}
                          aria-label={vi ? `Xóa ${masked}` : `Remove ${masked}`}
                          className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                        >
                          <Trash2 className="h-4 w-4" aria-hidden="true" />
                        </Button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </section>

        {/* Add Proxy Modal */}
        <Dialog open={showAddModal} onOpenChange={setShowAddModal}>
          <DialogContent className="max-w-lg">
            <DialogHeader>
              <DialogTitle className="section-heading">
                {vi ? "Thêm Proxy Pool" : "Add Proxies to Pool"}
              </DialogTitle>
              <DialogDescription>
                {vi
                  ? "Nhập danh sách proxy (mỗi dòng một proxy hoặc phân tách bởi dấu phẩy). Hỗ trợ HTTP, HTTPS, SOCKS5."
                  : "Enter proxy URLs (one per line or comma-separated). Supports HTTP, HTTPS, SOCKS5."}
              </DialogDescription>
            </DialogHeader>

            <div>
              <label htmlFor="proxies-bulk-input" className="sr-only">
                {vi ? "Danh sách Proxy URL" : "Proxy URLs"}
              </label>
              <textarea
                id="proxies-bulk-input"
                name="proxies"
                value={newProxiesText}
                onChange={(e) => {
                  setNewProxiesText(e.target.value);
                  if (addError) setAddError(null);
                }}
                spellCheck={false}
                placeholder={
                  "https://user:pass@203.0.113.10:8080\nsocks5://198.51.100.20:1080\nhttps://proxy.example.com:3128…"
                }
                rows={6}
                className="w-full rounded-lg border border-border bg-surface-2 p-3 font-mono text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
              {addError ? (
                <p role="alert" className="mt-2 text-xs text-destructive">
                  {addError}
                </p>
              ) : null}
            </div>

            <DialogFooter className="gap-2 sm:gap-0">
              <Button type="button" variant="outline" onClick={() => setShowAddModal(false)}>
                {vi ? "Hủy" : "Cancel"}
              </Button>
              <Button
                type="button"
                onClick={() => {
                  const list = newProxiesText
                    .split(/[\n,]/)
                    .map((s) => s.trim())
                    .filter(Boolean);
                  if (list.length === 0) {
                    setAddError(
                      vi ? "Vui lòng nhập ít nhất 1 proxy" : "Please enter at least 1 proxy",
                    );
                    return;
                  }
                  setAddError(null);
                  addProxiesMutation.mutate(list);
                }}
                disabled={addProxiesMutation.isPending}
              >
                {addProxiesMutation.isPending
                  ? vi
                    ? "Đang lưu…"
                    : "Saving…"
                  : vi
                    ? "Lưu Proxy"
                    : "Save Proxies"}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
        <ConfirmDialog
          open={proxyToRemove !== null}
          onOpenChange={(open) => {
            if (!open) setProxyToRemove(null);
          }}
          title={vi ? "Xác nhận xóa proxy?" : "Remove this proxy?"}
          description={proxyToRemove ? maskProxyCredentials(proxyToRemove).masked : ""}
          confirmLabel={vi ? "Xóa" : "Remove"}
          cancelLabel={vi ? "Hủy" : "Cancel"}
          destructive
          loading={deleteProxyMutation.isPending}
          onConfirm={() => {
            if (!proxyToRemove) return;
            deleteProxyMutation.mutate(proxyToRemove, {
              onSettled: () => setProxyToRemove(null),
            });
          }}
        />
      </div>
    </>
  );
}
