import { useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { memo, useCallback, useMemo, useState } from "react";
import { Loader2, Plus, RefreshCw, Send, Trash2, Webhook as WebhookIcon } from "lucide-react";
import { Topbar } from "@/components/app-shell";
import { lazyToast as toast } from "@/lib/lazy-toast";
import { LoadError } from "@/components/load-error";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { describeApiError } from "@/lib/api-client";
import type { TargetOut, WebhookOut, EventType } from "@/lib/api-types";
import { webhooksRepository } from "@/lib/repositories/webhooks";
import { prependWebhookInCache, removeWebhookFromCache } from "@/lib/live-cache-patch";
import { qk, useTargets, useWebhooks } from "@/lib/queries";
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
  const queryClient = useQueryClient();
  const [manualRefreshing, setManualRefreshing] = useState(false);
  const webhooksState = useWebhooks();
  const targetsState = useTargets();

  const webhooks = webhooksState.data ?? [];
  const targetById = useMemo(
    () => indexBy(targetsState.data ?? [], (t) => t.id),
    [targetsState.data],
  );

  const handleManualRefresh = useCallback(() => {
    setManualRefreshing(true);
    void queryClient
      .refetchQueries({ queryKey: qk.webhooks(), type: "active" })
      .finally(() => setManualRefreshing(false));
  }, [queryClient]);

  const handleWebhookCreated = useCallback(
    (created: WebhookOut) => {
      prependWebhookInCache(queryClient, created);
    },
    [queryClient],
  );

  const handleWebhookDeleted = useCallback(
    (id: string) => {
      removeWebhookFromCache(queryClient, id);
    },
    [queryClient],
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
              variant="outline"
              onClick={handleManualRefresh}
              disabled={manualRefreshing}
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${manualRefreshing ? "animate-spin" : ""}`}
                aria-hidden="true"
              />{" "}
              Refresh
            </Button>
            <NewWebhookDialog targets={targetsState.data ?? []} onCreated={handleWebhookCreated} />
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
            <div className="divide-y divide-border-subtle">
              {webhooks.map((w) => (
                <WebhookRow
                  key={w.id}
                  webhook={w}
                  targetUsername={
                    w.target_id ? (targetById.get(w.target_id)?.username ?? null) : null
                  }
                  onDeleted={handleWebhookDeleted}
                />
              ))}
            </div>
          )}
        </section>

        <p className="font-mono text-[11px] text-muted-foreground">
          Automatically formats payloads for Discord (Rich Embeds), Slack (Blocks), ntfy (Push
          Headers), or generic JSON with HMAC-SHA256 signatures.
        </p>
      </div>
    </>
  );
}

const WebhookRow = memo(function WebhookRow({
  webhook,
  targetUsername,
  onDeleted,
}: {
  webhook: WebhookOut;
  targetUsername: string | null;
  onDeleted: (id: string) => void;
}) {
  const tr = useT();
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
      toast.success(`Test ping delivered (${res.provider} · HTTP ${res.status_code})`, {
        description: webhook.url,
      });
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
      toast.success("Webhook removed", { description: webhook.url });
      setConfirmOpen(false);
      onDeleted(webhook.id);
    } catch (err) {
      setError(err);
      const info = describeApiError(err);
      toast.error(info.title, { description: info.message });
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-wrap items-start gap-3 px-4 py-4 transition-colors hover:bg-surface-2/45 sm:flex-nowrap sm:gap-4 sm:px-5">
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
        className="mt-0.5 grid h-9 w-9 shrink-0 place-items-center rounded-xl border border-coral-border bg-coral-soft text-coral-text"
      >
        <WebhookIcon className="h-4 w-4" />
      </span>
      <div className="min-w-0 flex-1">
        <div className="break-all font-mono text-xs font-medium text-foreground">{webhook.url}</div>
        <div className="mt-2 flex flex-wrap gap-1.5">
          {webhook.event_types.map((event) => (
            <span
              key={event}
              className="rounded-md border border-cobalt-border bg-cobalt-soft px-2 py-0.5 font-mono text-[10px] font-medium text-cobalt-text"
            >
              {event}
            </span>
          ))}
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-2 font-mono text-[11px] text-muted-foreground">
          <span>
            {webhook.target_id
              ? tr("page.webhooks.scope.target").replace(
                  "{username}",
                  String(targetUsername ?? webhook.target_id),
                )
              : tr("page.webhooks.scope.all")}
          </span>
          <span
            className={`inline-flex rounded-full border px-2 py-px text-[10px] font-semibold ${
              webhook.is_enabled
                ? "border-status-live-border bg-status-live-soft text-status-live-text"
                : "border-border-subtle bg-surface-2 text-muted-foreground"
            }`}
          >
            {webhook.is_enabled ? tr("page.webhooks.enabled") : tr("page.webhooks.disabled")}
          </span>
        </div>
        {error ? (
          <div role="alert" className="mt-1.5 text-[11px] text-destructive">
            {describeApiError(error).message}
          </div>
        ) : null}
      </div>
      <div className="ms-auto flex shrink-0 items-center gap-1.5">
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => void sendTestPing()}
          disabled={busy || testing}
          aria-label={`Send test ping to ${webhook.url}`}
          className="touch-expand gap-1.5"
        >
          {testing ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          ) : (
            <Send className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
          )}
          <span className="hidden sm:inline">Test</span>
        </Button>
        <Button
          type="button"
          variant="outline"
          size="iconSm"
          onClick={() => setConfirmOpen(true)}
          disabled={busy || testing}
          aria-label={`Delete webhook ${webhook.url}`}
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
});

function NewWebhookDialog({
  targets,
  onCreated,
}: {
  targets: TargetOut[];
  onCreated: (created: WebhookOut) => void;
}) {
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
      const created = await webhooksRepository.create({
        url: url.trim(),
        event_types: events,
        target_id: scope === "all" ? null : scope,
        secret: secret.trim() ? secret.trim() : null,
      });
      setOpen(false);
      setUrl("");
      setSecret("");
      onCreated(created);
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
          <Plus className="h-3.5 w-3.5" aria-hidden="true" /> New webhook
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>New webhook</DialogTitle>
          <DialogDescription>
            Auto-formats for Discord, Slack, ntfy.sh (or ?format=ntfy), and any custom HTTPS JSON
            endpoint.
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
            <Label id="webhook-events-label">Event types</Label>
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
                  className={`touch-44 rounded-lg border px-2.5 py-1.5 font-mono text-[11px] transition-colors ${
                    events.includes(event)
                      ? "border-coral-border bg-coral-soft font-semibold text-coral-text"
                      : "border-border-subtle bg-surface-2/60 text-muted-foreground hover:border-border-hover hover:text-foreground"
                  }`}
                >
                  {event}
                </button>
              ))}
            </div>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="webhook-scope">Scope</Label>
            <Select value={scope} onValueChange={setScope}>
              <SelectTrigger id="webhook-scope">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All targets</SelectItem>
                {targets.map((t) => (
                  <SelectItem key={t.id} value={t.id}>
                    @{t.username}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="webhook-secret">Secret (optional)</Label>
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
              Used for X-StreamKeeper-Signature HMAC verification; never returned after creation.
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
              Cancel
            </Button>
            <Button type="submit" disabled={submitting || !url.trim() || events.length === 0}>
              {submitting ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              ) : null}{" "}
              Create
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
