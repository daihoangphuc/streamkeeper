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
} from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { useLang } from "@/lib/i18n";
import { api, describeApiError } from "@/lib/api-client";
import { qk } from "@/lib/queries";
import { Topbar } from "@/components/app-shell";
import { KpiCard } from "@/components/kpi-card";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { AdminGuard } from "@/components/admin-guard";

export const Route = createFileRoute("/proxies")({
  component: () => (
    <AdminGuard>
      <ProxiesRoute />
    </AdminGuard>
  ),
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

function ProxiesRoute() {
  const lang = useLang();
  const queryClient = useQueryClient();
  const [newProxiesText, setNewProxiesText] = useState("");
  const [showAddModal, setShowAddModal] = useState(false);
  const [proxyToRemove, setProxyToRemove] = useState<string | null>(null);

  const { data, isLoading } = useQuery<ProxyPoolResponse>({
    queryKey: qk.proxies(),
    queryFn: async () => {
      const res = await api.get<ProxyPoolResponse>("/api/v1/proxies");
      return res.data;
    },
    refetchInterval: 15000,
    refetchOnWindowFocus: false,
    staleTime: 10000,
  });

  const { data: captchaStatus } = useQuery({
    queryKey: qk.captchaStatus(),
    queryFn: async () => {
      try {
        const res = await api.post<Record<string, unknown>>("/api/v1/captcha/test");
        return res.data;
      } catch (err: unknown) {
        const apiErr = err as { status?: number; message?: string };
        if (apiErr?.status === 400 || apiErr?.status === 404) {
          return { status: "not_configured", message: "Chưa cấu hình Captcha Solver" };
        }
        return { status: "error", message: apiErr?.message || "Lỗi kết nối máy chủ" };
      }
    },
    staleTime: 60000,
    refetchOnWindowFocus: false,
  });

  const testProxiesMutation = useMutation({
    mutationFn: async () => {
      const res = await api.post<{ total: number; healthy_count: number }>("/api/v1/proxies/test");
      return res.data;
    },
    onSuccess: (data) => {
      toast.success(
        lang === "vi"
          ? `Đã test ${data.total} proxy (${data.healthy_count} hoạt động tốt)`
          : `Tested ${data.total} proxies (${data.healthy_count} healthy)`,
      );
      void queryClient.invalidateQueries({ queryKey: ["proxy-pool"] });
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
    onSuccess: (data) => {
      toast.success(
        lang === "vi" ? `Đã thêm ${data.added_count} proxy` : `Added ${data.added_count} proxies`,
      );
      setNewProxiesText("");
      setShowAddModal(false);
      void queryClient.invalidateQueries({ queryKey: ["proxy-pool"] });
    },
    onError: (err: unknown) => {
      toast.error(describeApiError(err).message);
    },
  });

  const deleteProxyMutation = useMutation({
    mutationFn: async (url: string) => {
      const res = await api.delete<Record<string, unknown>>("/api/v1/proxies", { body: { url } });
      return res.data;
    },
    onSuccess: () => {
      toast.success(lang === "vi" ? "Đã xóa proxy" : "Proxy removed");
      void queryClient.invalidateQueries({ queryKey: ["proxy-pool"] });
    },
    onError: (err: unknown) => {
      toast.error(describeApiError(err).message);
    },
  });

  const proxies = data?.proxies || [];
  const healthyCount = proxies.filter((p) => p.status === "healthy").length;
  const cooldownCount = proxies.filter((p) => p.status === "cooldown").length;
  const deadCount = proxies.filter((p) => p.status === "dead").length;

  return (
    <>
      <Topbar
        title="Proxies & Anti-Bot"
        subtitle={`${proxies.length} proxies · ${healthyCount} healthy · ${cooldownCount} cooldown · ${deadCount} dead`}
        actions={
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              variant="ghost"
              onClick={() => testProxiesMutation.mutate()}
              disabled={testProxiesMutation.isPending || proxies.length === 0}
            >
              <Zap
                className={`h-3.5 w-3.5 text-warn ${testProxiesMutation.isPending ? "animate-spin" : ""}`}
              />{" "}
              {lang === "vi" ? "Test Ping" : "Test Ping"}
            </Button>
            <Button size="sm" onClick={() => setShowAddModal(true)}>
              <Plus className="h-3.5 w-3.5" />
              {lang === "vi" ? "Thêm Proxy" : "Add Proxy"}
            </Button>
          </div>
        }
      />

      <div className="page-container">
        {/* Overview Cards */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <KpiCard
            label={lang === "vi" ? "Tổng Proxy Trong Pool" : "Total Proxies"}
            icon={<Layers className="h-4 w-4" />}
            value={data?.total_count || 0}
            note={lang === "vi" ? "proxy trong danh sách" : "configured proxies"}
            accent="signal"
          />
          <KpiCard
            label={lang === "vi" ? "Hoạt Động Tốt" : "Healthy & Available"}
            icon={<CheckCircle2 className="h-4 w-4" />}
            value={healthyCount}
            note={lang === "vi" ? "sẵn sàng định tuyến" : "ready for scraping"}
            accent="success"
          />
          <KpiCard
            label={lang === "vi" ? "Đang Cooldown (403/429)" : "In Cooldown"}
            icon={<AlertTriangle className="h-4 w-4" />}
            value={cooldownCount}
            note={lang === "vi" ? "tạm dừng xoay vòng" : "backed off temporarily"}
            accent="warn"
          />
          <KpiCard
            label={lang === "vi" ? "Captcha Solver" : "Captcha Solver"}
            icon={<Sparkles className="h-4 w-4" />}
            value={
              captchaStatus?.status === "active"
                ? String(captchaStatus.provider ?? "")
                : lang === "vi"
                  ? "Chưa bật"
                  : "Inactive"
            }
            note={
              captchaStatus?.status === "active"
                ? `Balance: $${captchaStatus.balance_usd}`
                : lang === "vi"
                  ? "Cấu hình trong .env"
                  : "Configure in .env"
            }
            accent="primary"
          />
        </div>

        {/* Proxy List Table */}
        <div className="panel">
          <div className="flex items-center justify-between border-b border-border p-4">
            <h2 className="text-base font-semibold">
              {lang === "vi" ? "Danh sách Proxy Pool" : "Active Proxy Pool"}
            </h2>
            <span className="text-xs text-muted-foreground font-mono">
              Strategy: {data?.strategy || "least_used"}
            </span>
          </div>

          {isLoading ? (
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
              <ShieldCheck className="mx-auto h-12 w-12 text-muted-foreground/40" />
              <h3 className="mt-4 text-base font-semibold">
                {lang === "vi" ? "Chưa cấu hình Proxy nào" : "No Proxies configured"}
              </h3>
              <p className="mt-1 text-sm text-muted-foreground">
                {lang === "vi"
                  ? "Thêm danh sách HTTP / SOCKS5 proxy để kích hoạt cơ chế xoay vòng chống ban IP"
                  : "Add HTTP / SOCKS5 proxies to enable defensive IP rotation"}
              </p>
              <Button type="button" onClick={() => setShowAddModal(true)} className="mt-4 gap-2">
                <Plus className="h-4 w-4" aria-hidden="true" />
                {lang === "vi" ? "Thêm Proxy ngay" : "Add Proxies"}
              </Button>
            </div>
          ) : (
            <>
              <div className="sk-fade-in divide-y divide-border md:hidden">
                {proxies.map((p, idx) => (
                  <div key={p.url || idx} className="space-y-2.5 p-4">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="break-all font-mono text-xs font-semibold text-foreground">
                          {p.url}
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-2 font-mono text-[11px] text-muted-foreground">
                          <span className="uppercase">{p.protocol}</span>
                          <span
                            className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium font-sans ${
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
                      </div>
                      <Button
                        type="button"
                        variant="ghost"
                        size="iconSm"
                        onClick={() => setProxyToRemove(p.url)}
                        aria-label={lang === "vi" ? "Xóa proxy" : "Remove proxy"}
                        className="shrink-0 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                      >
                        <Trash2 className="h-4 w-4" aria-hidden="true" />
                      </Button>
                    </div>
                    <div className="grid grid-cols-3 gap-2 rounded-md border border-border/60 bg-surface-2/40 p-2.5 font-mono text-[11px] tabular-nums">
                      <div>
                        <div className="data-label">latency</div>
                        <div
                          className={
                            p.latency_ms > 0
                              ? p.latency_ms < 500
                                ? "font-semibold text-success"
                                : p.latency_ms < 1500
                                  ? "font-semibold text-warn"
                                  : "font-semibold text-destructive"
                              : "text-muted-foreground"
                          }
                        >
                          {p.latency_ms > 0 ? `${p.latency_ms} ms` : "--"}
                        </div>
                      </div>
                      <div>
                        <div className="data-label">score</div>
                        <div className="font-semibold text-foreground">{p.reputation_score}</div>
                      </div>
                      <div>
                        <div className="data-label">pass / fail</div>
                        <div>
                          <span className="font-bold text-success">{p.success_count}</span> /{" "}
                          <span className="font-bold text-destructive">{p.failure_count}</span>
                        </div>
                      </div>
                    </div>
                  </div>
                ))}
              </div>

              <div className="scroll-x hidden md:block">
                <table className="w-full text-left text-sm">
                  <thead className="border-b border-border bg-accent/40 data-label">
                    <tr>
                      <th className="p-3 pl-4">Proxy URL</th>
                      <th className="p-3">Protocol</th>
                      <th className="p-3">Status</th>
                      <th className="p-3">Latency</th>
                      <th className="p-3">Score</th>
                      <th className="p-3">Stats (Pass / Fail)</th>
                      <th className="p-3 pr-4 text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border font-mono text-xs tabular-nums">
                    {proxies.map((p, idx) => (
                      <tr key={p.url || idx} className="hover:bg-accent/20">
                        <td className="p-3 pl-4 font-semibold text-foreground">{p.url}</td>
                        <td className="p-3 uppercase text-muted-foreground">{p.protocol}</td>
                        <td className="p-3">
                          <span
                            className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium font-sans ${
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
                        </td>
                        <td className="p-3">
                          {p.latency_ms > 0 ? (
                            <span
                              className={
                                p.latency_ms < 500
                                  ? "text-success font-semibold"
                                  : p.latency_ms < 1500
                                    ? "text-warn font-semibold"
                                    : "text-destructive font-semibold"
                              }
                            >
                              {p.latency_ms} ms
                            </span>
                          ) : (
                            <span className="text-muted-foreground">--</span>
                          )}
                        </td>
                        <td className="p-3">
                          <div className="flex items-center gap-2">
                            <span className="font-bold text-foreground font-sans">
                              {p.reputation_score}
                            </span>
                            <div className="h-1.5 w-12 overflow-hidden rounded-full bg-accent">
                              <div
                                className="h-full bg-primary"
                                style={{ width: `${Math.min(100, p.reputation_score)}%` }}
                              />
                            </div>
                          </div>
                        </td>
                        <td className="p-3 text-muted-foreground">
                          <span className="text-success font-bold">{p.success_count}</span> /{" "}
                          <span className="text-destructive font-bold">{p.failure_count}</span>
                        </td>
                        <td className="p-3 pr-4 text-right">
                          <Button
                            type="button"
                            variant="ghost"
                            size="iconSm"
                            onClick={() => setProxyToRemove(p.url)}
                            aria-label={lang === "vi" ? "Xóa proxy" : "Remove proxy"}
                            className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                          >
                            <Trash2 className="h-4 w-4" aria-hidden="true" />
                          </Button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>

        {/* Add Proxy Modal */}
        <Dialog open={showAddModal} onOpenChange={setShowAddModal}>
          <DialogContent className="max-w-lg">
            <DialogHeader>
              <DialogTitle className="section-heading">
                {lang === "vi" ? "Thêm Proxy Pool" : "Add Proxies to Pool"}
              </DialogTitle>
              <DialogDescription>
                {lang === "vi"
                  ? "Nhập danh sách proxy (mỗi dòng một proxy hoặc phân tách bởi dấu phẩy). Hỗ trợ HTTP, HTTPS, SOCKS5."
                  : "Enter proxy URLs (one per line or comma-separated). Supports HTTP, HTTPS, SOCKS5."}
              </DialogDescription>
            </DialogHeader>

            <div>
              <label htmlFor="proxies-bulk-input" className="sr-only">
                {lang === "vi" ? "Danh sách Proxy URL" : "Proxy URLs"}
              </label>
              <textarea
                id="proxies-bulk-input"
                value={newProxiesText}
                onChange={(e) => setNewProxiesText(e.target.value)}
                spellCheck={false}
                placeholder={
                  "http://user:pass@192.168.1.1:8080\nsocks5://10.0.0.1:1080\nhttp://proxy.example.com:3128…"
                }
                rows={6}
                className="w-full rounded-lg border border-border bg-surface-2 p-3 font-mono text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
            </div>

            <DialogFooter className="gap-2 sm:gap-0">
              <Button type="button" variant="outline" onClick={() => setShowAddModal(false)}>
                {lang === "vi" ? "Hủy" : "Cancel"}
              </Button>
              <Button
                type="button"
                onClick={() => {
                  const list = newProxiesText
                    .split(/[\n,]/)
                    .map((s) => s.trim())
                    .filter(Boolean);
                  if (list.length === 0) {
                    toast.error(
                      lang === "vi"
                        ? "Vui lòng nhập ít nhất 1 proxy"
                        : "Please enter at least 1 proxy",
                    );
                    return;
                  }
                  addProxiesMutation.mutate(list);
                }}
                disabled={addProxiesMutation.isPending}
              >
                {addProxiesMutation.isPending
                  ? lang === "vi"
                    ? "Đang lưu…"
                    : "Saving…"
                  : lang === "vi"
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
          title={lang === "vi" ? "Xác nhận xóa proxy?" : "Remove this proxy?"}
          description={proxyToRemove ?? ""}
          confirmLabel={lang === "vi" ? "Xóa" : "Remove"}
          cancelLabel={lang === "vi" ? "Hủy" : "Cancel"}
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
