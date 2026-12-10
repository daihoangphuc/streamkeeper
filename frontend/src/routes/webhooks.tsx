import { createFileRoute } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import { Loader2, Plus, RefreshCw, Send, Trash2, Webhook as WebhookIcon } from "lucide-react";
import { Topbar } from "@/components/app-shell";
import { lazyToast as toast } from "@/lib/lazy-toast";
import { LoadError } from "@/components/load-error";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { describeApiError } from "@/lib/api-client";
import type { TargetOut, WebhookOut, EventType } from "@/lib/api-types";
import { webhooksRepository } from "@/lib/repositories/webhooks";
import { useTargets, useWebhooks } from "@/lib/queries";
import { indexBy } from "@/lib/recording-display";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useLang, useT } from "@/lib/i18n";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { AdminGuard } from "@/components/admin-guard";

function WebhooksGuard() {
  return (
    <AdminGuard>
      <WebhooksPage />
    </AdminGuard>
  );
}

export const Route = createFileRoute("/webhooks")({
  head: () => ({
    meta: [{ title: "Webhooks — StreamKeeper" }, { name: "robots", content: "noindex" }],
  }),
  component: WebhooksGuard,
});

const EVENT_CATALOG: EventType[] = [
  "recording.started",
  "recording.finished",
  "recording.failed",
  "target.error",
];

function WebhooksPage() {
  const tr = useT();
  const vi = useLang() === "vi";
  const webhooksState = useWebhooks();
  const targetsState = useTargets();

  const webhooks = webhooksState.data ?? [];
  const targetById = useMemo(
    () => indexBy(targetsState.data ?? [], (t) => t.id),
    [targetsState.data],
  );

  return (
    <>
      <Topbar
        title={tr("page.webhooks.title")}
        subtitle={
          webhooksState.error
            ? tr("common.error")
            : `${webhooks.length} endpoints · ${webhooks.filter((w) => w.is_enabled).length} active`
        }
        actions={
          <div className="flex items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={webhooksState.refetch}
              disabled={webhooksState.loading}
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${webhooksState.loading ? "animate-spin" : ""}`}
                aria-hidden="true"
              />{" "}
              {vi ? "Làm mới" : "Refresh"}
            </Button>
            <NewWebhookDialog targets={targetsState.data ?? []} onCreated={webhooksState.refetch} />
          </div>
        }
      />

      <div className="page-container">
        <section className="panel overflow-hidden">
          {webhooksState.initialLoading ? (
            <div className="space-y-3 p-5">
              {Array.from({ length: 3 }).map((_, i) => (
                <div key={i} className="sk-shimmer h-16 rounded bg-surface-2" />
              ))}
            </div>
          ) : webhooksState.error ? (
            <LoadError error={webhooksState.error} onRetry={webhooksState.refetch} />
          ) : webhooks.length === 0 ? (
            <div className="p-14 text-center text-sm text-muted-foreground">
              {tr("page.webhooks.empty")}
            </div>
          ) : (
            <div className="divide-y divide-border">
              {webhooks.map((w) => (
                <WebhookRow
                  key={w.id}
                  webhook={w}
                  targetUsername={
                    w.target_id ? (targetById.get(w.target_id)?.username ?? null) : null
                  }
                  onChanged={webhooksState.refetch}
                />
              ))}
            </div>
          )}
        </section>

        <p className="font-mono text-[11px] text-muted-foreground">
          {vi
            ? "Tự động định dạng chuẩn mở cho Discord (Rich Embeds), Slack (Blocks), ntfy (Push Headers) hoặc JSON chung kèm chữ ký HMAC-SHA256."
            : "Automatically formats payloads for Discord (Rich Embeds), Slack (Blocks), ntfy (Push Headers), or generic JSON with HMAC-SHA256 signatures."}
        </p>
      </div>
    </>
  );
}

function WebhookRow({
  webhook,
  targetUsername,
  onChanged,
}: {
  webhook: WebhookOut;
  targetUsername: string | null;
  onChanged: () => void;
}) {
  const tr = useT();
  const vi = useLang() === "vi";
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);

  async function sendTestPing() {
    if (testing || busy) return;
    setTesting(true);
    setError(null);
    try {
      const res = await webhooksRepository.test(webhook.id);
      toast.success(
        vi
          ? `Gửi thử thành công (${res.provider} · HTTP ${res.status_code})`
          : `Test ping delivered (${res.provider} · HTTP ${res.status_code})`,
        { description: webhook.url },
      );
    } catch (err) {
      setError(err);
      const info = describeApiError(err);
      toast.error(info.title, { description: info.message });
    } finally {
      setTesting(false);
    }
  }

  async function remove() {
    setBusy(true);
    setError(null);
    try {
      await webhooksRepository.remove(webhook.id);
      toast.success(vi ? "Đã xoá webhook" : "Webhook removed", { description: webhook.url });
      setConfirmOpen(false);
      onChanged();
    } catch (err) {
      setError(err);
      const info = describeApiError(err);
      toast.error(info.title, { description: info.message });
      setBusy(false);
    }
  }

  return (
    <div className="flex items-start gap-4 px-5 py-4">
      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title={tr("page.webhooks.deleteTitle")}
        description={tr("page.webhooks.deleteDescription").replace("{url}", webhook.url)}
        confirmLabel={tr("page.webhooks.deleteConfirm")}
        destructive
        loading={busy}
        onConfirm={() => void remove()}
      />
      <span
        aria-hidden="true"
        className="mt-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-md bg-surface-2 text-primary"
      >
        <WebhookIcon className="h-4 w-4" />
      </span>
      <div className="min-w-0 flex-1">
        <div className="break-all font-mono text-xs">{webhook.url}</div>
        <div className="mt-1.5 flex flex-wrap gap-1.5">
          {webhook.event_types.map((event) => (
            <span
              key={event}
              className="rounded border border-border bg-surface-2 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground"
            >
              {event}
            </span>
          ))}
        </div>
        <div className="mt-1.5 font-mono text-[11px] text-muted-foreground">
          {webhook.target_id
            ? tr("page.webhooks.scope.target").replace(
                "{username}",
                String(targetUsername ?? webhook.target_id),
              )
            : tr("page.webhooks.scope.all")}{" "}
          · {webhook.is_enabled ? tr("page.webhooks.enabled") : tr("page.webhooks.disabled")}
        </div>
        {error ? (
          <div role="alert" className="mt-1.5 text-[11px] text-destructive">
            {describeApiError(error).message}
          </div>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => void sendTestPing()}
          disabled={busy || testing}
          aria-label={vi ? `Gửi thử tới ${webhook.url}` : `Send test ping to ${webhook.url}`}
          className="touch-expand gap-1.5"
        >
          {testing ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          ) : (
            <Send className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
          )}
          <span className="hidden sm:inline">{vi ? "Gửi thử" : "Test"}</span>
        </Button>
        <Button
          type="button"
          variant="outline"
          size="iconSm"
          onClick={() => setConfirmOpen(true)}
          disabled={busy || testing}
          aria-label={vi ? `Xoá webhook ${webhook.url}` : `Delete webhook ${webhook.url}`}
          className="touch-expand shrink-0 text-muted-foreground hover:border-destructive/40 hover:bg-destructive/10 hover:text-destructive"
        >
          {busy ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          ) : (
            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
          )}
        </Button>
      </div>
    </div>
  );
}

function NewWebhookDialog({ targets, onCreated }: { targets: TargetOut[]; onCreated: () => void }) {
  const vi = useLang() === "vi";
  const [open, setOpen] = useState(false);
  const [url, setUrl] = useState("");
  const [secret, setSecret] = useState("");
  const [scope, setScope] = useState("all");
  const [events, setEvents] = useState<EventType[]>(["recording.finished"]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<unknown>(null);

  function toggleEvent(event: EventType) {
    setEvents((current) =>
      current.includes(event) ? current.filter((e) => e !== event) : [...current, event],
    );
  }

  async function submit() {
    if (submitting || !url.trim() || events.length === 0) return;
    setSubmitting(true);
    setError(null);
    try {
      await webhooksRepository.create({
        url: url.trim(),
        event_types: events,
        target_id: scope === "all" ? null : scope,
        secret: secret.trim() ? secret.trim() : null,
      });
      setOpen(false);
      setUrl("");
      setSecret("");
      onCreated();
    } catch (err) {
      setError(err);
    } finally {
      setSubmitting(false);
    }
  }

  const described = error ? describeApiError(error) : null;

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button type="button" size="sm">
          <Plus className="h-3.5 w-3.5" aria-hidden="true" /> {vi ? "Thêm webhook" : "New webhook"}
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{vi ? "Tạo webhook mới" : "New webhook"}</DialogTitle>
          <DialogDescription>
            {vi
              ? "Hỗ trợ tự động định dạng cho Discord, Slack, ntfy.sh (hoặc ?format=ntfy) và mọi endpoint HTTPS JSON."
              : "Auto-formats for Discord, Slack, ntfy.sh (or ?format=ntfy), and any custom HTTPS JSON endpoint."}
          </DialogDescription>
        </DialogHeader>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
          className="space-y-3"
        >
          <div className="space-y-1.5">
            <Label htmlFor="webhook-url">Endpoint URL</Label>
            <Input
              id="webhook-url"
              name="url"
              type="url"
              autoComplete="off"
              spellCheck={false}
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://discord.com/api/webhooks/… | https://ntfy.sh/topic | https://hooks.slack.com/…"
              className="font-mono"
            />
          </div>
          <div className="space-y-1.5">
            <Label id="webhook-events-label">{vi ? "Loại sự kiện" : "Event types"}</Label>
            <div
              role="group"
              aria-labelledby="webhook-events-label"
              className="flex flex-wrap gap-1.5"
            >
              {EVENT_CATALOG.map((event) => (
                <button
                  key={event}
                  type="button"
                  aria-pressed={events.includes(event)}
                  onClick={() => toggleEvent(event)}
                  className={`touch-44 rounded border px-2.5 py-1.5 font-mono text-[11px] transition-colors ${
                    events.includes(event)
                      ? "border-primary bg-primary/10 text-primary"
                      : "border-border text-muted-foreground hover:text-foreground"
                  }`}
                >
                  {event}
                </button>
              ))}
            </div>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="webhook-scope">{vi ? "Phạm vi" : "Scope"}</Label>
            <Select value={scope} onValueChange={setScope}>
              <SelectTrigger id="webhook-scope">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">{vi ? "Tất cả targets" : "All targets"}</SelectItem>
                {targets.map((t) => (
                  <SelectItem key={t.id} value={t.id}>
                    @{t.username}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="webhook-secret">{vi ? "Secret (tùy chọn)" : "Secret (optional)"}</Label>
            <Input
              id="webhook-secret"
              name="secret"
              type="password"
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
              autoComplete="off"
              spellCheck={false}
              className="font-mono"
            />
            <p className="text-[11px] text-muted-foreground">
              {vi
                ? "Dùng để tạo chữ ký HMAC X-StreamKeeper-Signature; không bao giờ được gửi lại sau khi lưu."
                : "Used for X-StreamKeeper-Signature HMAC verification; never returned after creation."}
            </p>
          </div>
          {described ? (
            <div
              role="alert"
              className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2"
            >
              <div className="text-xs font-medium text-destructive">{described.title}</div>
              <div className="mt-0.5 text-[11px] text-muted-foreground">{described.message}</div>
            </div>
          ) : null}
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              onClick={() => setOpen(false)}
              disabled={submitting}
            >
              {vi ? "Huỷ" : "Cancel"}
            </Button>
            <Button type="submit" disabled={submitting || !url.trim() || events.length === 0}>
              {submitting ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              ) : null}{" "}
              {vi ? "Tạo webhook" : "Create"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
