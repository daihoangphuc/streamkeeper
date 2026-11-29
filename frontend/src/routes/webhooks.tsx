import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { Loader2, Plus, RefreshCw, Trash2, Webhook as WebhookIcon } from "lucide-react";
import { Topbar } from "@/components/app-shell";
import { toast } from "sonner";
import { LoadError } from "@/components/load-error";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { describeApiError } from "@/lib/api-client";
import type { TargetOut, WebhookOut, EventType } from "@/lib/api-types";
import { webhooksRepository } from "@/lib/repositories";
import { useTargets, useWebhooks } from "@/lib/queries";
import { indexBy } from "@/lib/recording-display";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useT } from "@/lib/i18n";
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

export const Route = createFileRoute("/webhooks")({
  head: () => ({
    meta: [
      { title: "Webhooks — StreamKeeper" },
      { name: "description", content: "Outbound event delivery endpoints." },
      { property: "og:title", content: "Webhooks — StreamKeeper" },
      { property: "og:description", content: "Outbound event delivery endpoints." },
    ],
  }),
  component: () => (
    <AdminGuard>
      <Webhooks />
    </AdminGuard>
  ),
});

/**
 * Danh muc event trung khop voi enum EventType cua BE (domain.py) — truoc day
 * la cac gia tri bia ("target.went_live", "session.heartbeat") ma BE khong bao
 * gio phat, webhook dang ky khong bao gio duoc goi.
 */
const EVENT_CATALOG: EventType[] = [
  "recording.started",
  "recording.finished",
  "recording.failed",
  "target.error",
];

function Webhooks() {
  const tr = useT();
  const webhooksState = useWebhooks();
  const targetsState = useTargets();

  const webhooks = webhooksState.data ?? [];
  const targetById = indexBy(targetsState.data ?? [], (t) => t.id);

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
              size="sm"
              variant="ghost"
              onClick={webhooksState.refetch}
              disabled={webhooksState.loading}
            >
              <RefreshCw className={`h-3.5 w-3.5 ${webhooksState.loading ? "animate-spin" : ""}`} />{" "}
              Refresh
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
                <div key={i} className="h-16 animate-pulse rounded bg-surface-2" />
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
          API chỉ có GET / POST / DELETE — không có PATCH, nên không thể bật/tắt một webhook từ giao
          diện. WebhookOut cũng không trả về created_at, secret hay lịch sử gửi.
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
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);

  async function remove() {
    setBusy(true);
    setError(null);
    try {
      await webhooksRepository.remove(webhook.id);
      toast.success("Đã xoá webhook", { description: webhook.url });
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
      <span className="mt-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-md bg-surface-2 text-primary">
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
          <div className="mt-1.5 text-[11px] text-destructive">
            {describeApiError(error).message}
          </div>
        ) : null}
      </div>
      <Button
        type="button"
        variant="outline"
        size="iconSm"
        onClick={() => setConfirmOpen(true)}
        disabled={busy}
        aria-label="Delete webhook"
        className="shrink-0 text-muted-foreground hover:border-destructive/40 hover:bg-destructive/10 hover:text-destructive"
      >
        {busy ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
        ) : (
          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
        )}
      </Button>
    </div>
  );
}

function NewWebhookDialog({ targets, onCreated }: { targets: TargetOut[]; onCreated: () => void }) {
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
    if (submitting) return;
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
        <Button size="sm">
          <Plus className="h-3.5 w-3.5" /> New webhook
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>New webhook</DialogTitle>
          <DialogDescription>
            POST /api/v1/webhooks — url, event_types, target_id, secret.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label>URL</Label>
            <Input
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://hooks.example.com/streamkeeper"
              className="font-mono"
            />
          </div>
          <div className="space-y-1.5">
            <Label>Event types</Label>
            <div className="flex flex-wrap gap-1.5">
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
            <p className="text-[11px] text-muted-foreground">
              Danh sách gợi ý — tài liệu không liệt kê giá trị của enum{" "}
              <span className="font-mono">EventType</span>, cần backend xác nhận.
            </p>
          </div>
          <div className="space-y-1.5">
            <Label>Scope</Label>
            <Select value={scope} onValueChange={setScope}>
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Tất cả targets</SelectItem>
                {targets.map((t) => (
                  <SelectItem key={t.id} value={t.id}>
                    @{t.username}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label>Secret (tùy chọn)</Label>
            <Input
              type="password"
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
              autoComplete="off"
              className="font-mono"
            />
            <p className="text-[11px] text-muted-foreground">
              Gửi lên khi tạo nhưng không bao giờ được trả về — WebhookOut không chứa secret.
            </p>
          </div>
          {described ? (
            <div className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2">
              <div className="text-xs font-medium text-destructive">{described.title}</div>
              <div className="mt-0.5 text-[11px] text-muted-foreground">{described.message}</div>
            </div>
          ) : null}
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={() => setOpen(false)} disabled={submitting}>
            Cancel
          </Button>
          <Button onClick={submit} disabled={submitting || !url.trim() || events.length === 0}>
            {submitting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null} Create
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
