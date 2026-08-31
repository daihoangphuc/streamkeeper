import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import { KeyRound, Loader2, ShieldCheck, Signal } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ThemeToggle } from "@/components/user-menu";
import { api, describeApiError, isApiBaseUrlConfigured } from "@/lib/api-client";
import { clearApiKey, getApiKey, setApiKey } from "@/lib/api-key-store";

/**
 * Màn đăng nhập bằng API key.
 *
 * Trước đây người dùng chưa có key sẽ bị đẩy thẳng vào /settings — một trang
 * cấu hình đầy thứ khác — nên cảm giác như bị đá văng chứ không phải đăng nhập.
 * Trang này là cửa vào duy nhất: nhập key -> gọi thử GET /api/v1/targets để xác
 * thực -> chỉ lưu key khi backend thật sự chấp nhận.
 */
export const Route = createFileRoute("/login")({
  head: () => ({
    meta: [{ title: "Đăng nhập — StreamKeeper" }, { name: "robots", content: "noindex" }],
  }),
  component: Login,
});

function Login() {
  const navigate = useNavigate();
  const [key, setKey] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const params = useMemo(
    () => (typeof window === "undefined" ? null : new URLSearchParams(window.location.search)),
    [],
  );
  const reason = params?.get("reason");
  const redirect = params?.get("redirect") || "/";

  // Đã có key hợp lệ sẵn thì không bắt đăng nhập lại.
  useEffect(() => {
    if (getApiKey() && !reason) void navigate({ to: redirect, replace: true });
  }, [navigate, reason, redirect]);

  async function submit(e?: React.FormEvent) {
    e?.preventDefault();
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
      toast.success("Đăng nhập thành công");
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
            <h1 className="text-lg font-semibold tracking-tight">Đăng nhập</h1>
            <p className="mt-1 text-xs text-muted-foreground">
              Console dùng một API key dài hạn gửi qua header{" "}
              <code className="font-mono">Authorization: Bearer</code>.
            </p>
          </div>

          {reason === "unauthorized" ? (
            <div className="rounded-md border border-warn/40 bg-warn/10 px-3 py-2 text-[11px] text-muted-foreground">
              Phiên trước bị backend từ chối (401) nên key đã bị xoá. Nhập lại key còn hiệu lực.
            </div>
          ) : null}

          {!isApiBaseUrlConfigured() ? (
            <div className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-[11px] text-muted-foreground">
              Chưa khai báo <code className="font-mono">VITE_API_BASE_URL</code>, FE chưa biết gọi
              backend ở đâu.
            </div>
          ) : null}

          <div className="space-y-1.5">
            <Label htmlFor="api-key">API key</Label>
            <div className="relative">
              <KeyRound className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                id="api-key"
                type="password"
                autoFocus
                autoComplete="current-password"
                value={key}
                onChange={(e) => setKey(e.target.value)}
                placeholder="sk_live_…"
                className="bg-surface pl-9 font-mono"
              />
            </div>
            <p className="text-[11px] text-muted-foreground">
              Key được lưu trong localStorage của trình duyệt này và có thể xoá bất kỳ lúc nào bằng
              nút Đăng xuất.
            </p>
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
            Xác thực và vào console
          </Button>
        </form>

        <p className="mt-4 text-center font-mono text-[10px] uppercase tracking-widest text-muted-foreground">
          key sai sẽ nhận 401 và không được lưu
        </p>
      </div>
    </div>
  );
}
