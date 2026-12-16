import { Link } from "@tanstack/react-router";
import { Suspense, lazy, useMemo, useState } from "react";
import { Compass, ListPlus, Loader2, Plus } from "lucide-react";
import { lazyToast as toast } from "@/lib/lazy-toast";

import { InlineApiError } from "@/components/load-error";
import { API_LIMITS, type PlatformOut, type QualityPref, type TargetOut } from "@/lib/api-types";
import { targetsRepository } from "@/lib/repositories/targets";
import { useT } from "@/lib/i18n";
import { useBillingVisibility } from "@/lib/use-billing-visibility";
import { useCurrentUser } from "@/lib/use-current-user";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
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

const LazyFreeRenewalDialog = lazy(() =>
  import("@/components/free-renewal-dialog").then((m) => ({ default: m.FreeRenewalDialog })),
);

export function AddTargetDialog({
  platforms,
  onCreated,
  planTier = "free",
  maxTargets = 0,
  targetsCount = 0,
}: {
  platforms: PlatformOut[];
  onCreated: (created?: TargetOut) => void;
  planTier?: string;
  maxTargets?: number;
  targetsCount?: number;
}) {
  const tr = useT();
  const { isAdmin, isUnlimited, canRecord, isPlanExpired, freeCheckinEnabled, freeCheckinDays } =
    useCurrentUser();
  const { billingVisible } = useBillingVisibility();
  const [open, setOpen] = useState(false);
  const [renewOpen, setRenewOpen] = useState(false);
  const [platform, setPlatform] = useState("tiktok");
  const [username, setUsername] = useState("");
  const [quality, setQuality] = useState<QualityPref>("source");
  const [interval, setIntervalValue] = useState("60");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const planExpired = !canRecord || isPlanExpired || planTier === "expired";
  const atQuotaLimit = planExpired || (!isUnlimited && targetsCount >= maxTargets);

  async function submit() {
    if (submitting || atQuotaLimit || !username.trim()) return;
    setSubmitting(true);
    setError(null);
    try {
      // TargetCreate only accepts {platform, username}; quality and interval
      // are PATCH-only, so a second call applies them when they differ.
      const created = await targetsRepository.create({ platform, username: username.trim() });
      let finalTarget = created;
      const intervalSeconds = Number(interval);
      if (quality !== created.quality_pref || intervalSeconds !== created.check_interval_seconds) {
        finalTarget = await targetsRepository.update(created.id, {
          quality_pref: quality,
          check_interval_seconds: intervalSeconds,
        });
      }
      setOpen(false);
      setUsername("");
      onCreated(finalTarget);
    } catch (err) {
      setError(err);
    } finally {
      setSubmitting(false);
    }
  }

  const enabledPlatforms = platforms.filter((p) => p.is_enabled);

  return (
    <>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogTrigger asChild>
          <Button type="button" size="sm">
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />{" "}
            {isAdmin ? "Add target" : tr("targetDialog.addChannel")}
          </Button>
        </DialogTrigger>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{isAdmin ? "Add target" : tr("targetDialog.addChannelTitle")}</DialogTitle>
            <DialogDescription>{tr("targetDialog.addDesc")}</DialogDescription>
          </DialogHeader>
          <div className="flex items-center justify-between gap-2 rounded-xl border border-coral-border bg-coral-soft p-3 text-xs text-muted-foreground">
            <span>{tr("targetDialog.unsureHandle")}</span>
            <Link
              to="/discovery"
              className="flex shrink-0 items-center gap-1 font-semibold text-coral-text hover:underline"
              onClick={() => setOpen(false)}
            >
              <span>{tr("targetDialog.openDiscovery")}</span>
              <Compass className="h-3 w-3" aria-hidden="true" />
            </Link>
          </div>
          {atQuotaLimit ? (
            <div className="flex items-center justify-between gap-2 rounded-md border border-warn/40 bg-warn/10 px-3 py-2 text-xs text-warn">
              <span>
                {planExpired
                  ? billingVisible
                    ? tr("targetDialog.expiredBilling")
                    : freeCheckinEnabled
                      ? tr("checkin.expiredDialogNote", { days: freeCheckinDays })
                      : tr("targetDialog.expiredNoBilling")
                  : billingVisible
                    ? tr("targetDialog.quotaBilling", {
                        used: targetsCount,
                        max: maxTargets,
                        plan:
                          planTier === "free"
                            ? tr("plan.trial")
                            : planTier === "unlimited"
                              ? tr("plan.unlimited")
                              : planTier === "expired"
                                ? tr("shell.planExpiredShort")
                                : planTier.toUpperCase(),
                      })
                    : tr("targetDialog.quotaNoBilling", {
                        used: targetsCount,
                        max: maxTargets,
                      })}
              </span>
              {billingVisible ? (
                <Link
                  to="/pricing"
                  onClick={() => setOpen(false)}
                  className="shrink-0 font-semibold underline underline-offset-2 hover:opacity-80"
                >
                  {tr("targetDialog.viewPricing")}
                </Link>
              ) : planExpired && freeCheckinEnabled ? (
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    setRenewOpen(true);
                  }}
                  className="shrink-0 font-semibold underline underline-offset-2 hover:opacity-80"
                >
                  {tr("checkin.renewNowShort")}
                </button>
              ) : null}
            </div>
          ) : null}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
            className="space-y-3"
          >
            {isAdmin || enabledPlatforms.length > 1 ? (
              <div className="space-y-1.5">
                <Label htmlFor="add-target-platform">{tr("targetDialog.platform")}</Label>
                <Select value={platform} onValueChange={setPlatform}>
                  <SelectTrigger id="add-target-platform">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {(enabledPlatforms.length > 0
                      ? enabledPlatforms
                      : [{ code: "tiktok", display_name: "TikTok", is_enabled: true }]
                    ).map((p) => (
                      <SelectItem key={p.code} value={p.code}>
                        {p.display_name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            ) : null}
            <div className="space-y-1.5">
              <Label htmlFor="add-target-username">{tr("targetDialog.username")}</Label>
              <Input
                id="add-target-username"
                name="username"
                dir="ltr"
                autoComplete="off"
                spellCheck={false}
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="luna.streams"
                className="font-mono"
              />
              <p className="text-[11px] text-muted-foreground">{tr("targetDialog.usernameHelp")}</p>
            </div>
            {isAdmin ? (
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="add-target-quality">Quality</Label>
                  <Select value={quality} onValueChange={(v) => setQuality(v as QualityPref)}>
                    <SelectTrigger id="add-target-quality">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="source">source</SelectItem>
                      <SelectItem value="fhd">fhd (1080p)</SelectItem>
                      <SelectItem value="hd">hd (720p)</SelectItem>
                      <SelectItem value="sd">sd</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="add-target-interval">Check interval</Label>
                  <Select value={interval} onValueChange={setIntervalValue}>
                    <SelectTrigger id="add-target-interval">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={String(API_LIMITS.checkIntervalSeconds.min)}>
                        {API_LIMITS.checkIntervalSeconds.min}s (min)
                      </SelectItem>
                      <SelectItem value="10">10s</SelectItem>
                      <SelectItem value="30">30s</SelectItem>
                      <SelectItem value="60">60s</SelectItem>
                      <SelectItem value="300">5m</SelectItem>
                      <SelectItem value="900">15m</SelectItem>
                      <SelectItem value={String(API_LIMITS.checkIntervalSeconds.max)}>
                        1h (max)
                      </SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>
            ) : null}
            <InlineApiError error={error} />
            <DialogFooter>
              <Button
                type="button"
                variant="ghost"
                onClick={() => setOpen(false)}
                disabled={submitting}
              >
                {tr("common.cancel")}
              </Button>
              <Button type="submit" disabled={submitting || !username.trim() || atQuotaLimit}>
                {submitting ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                ) : null}{" "}
                {isAdmin ? "Add target" : tr("targetDialog.addChannel")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      {renewOpen ? (
        <Suspense fallback={null}>
          <LazyFreeRenewalDialog
            open={renewOpen}
            onOpenChange={setRenewOpen}
            onRenewed={() => onCreated()}
          />
        </Suspense>
      ) : null}
    </>
  );
}

function parseBulkHandles(raw: string): string[] {
  const tokens = raw.split(/[\n,\s]+/);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tok of tokens) {
    const trimmed = tok.trim();
    if (!trimmed) continue;
    const match = /\/@([A-Za-z0-9_.-]+)/.exec(trimmed);
    const clean = (match ? match[1] : trimmed).replace(/^@+/, "").trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

export function BulkAddTargetDialog({
  platforms,
  onCreated,
  planTier = "free",
  maxTargets = 0,
  targetsCount = 0,
}: {
  platforms: PlatformOut[];
  onCreated: () => void;
  planTier?: string;
  maxTargets?: number;
  targetsCount?: number;
}) {
  const tr = useT();
  const { isAdmin, isUnlimited, canRecord, isPlanExpired, freeCheckinEnabled, freeCheckinDays } =
    useCurrentUser();
  const { billingVisible } = useBillingVisibility();
  const [open, setOpen] = useState(false);
  const [renewOpen, setRenewOpen] = useState(false);
  const [platform, setPlatform] = useState("tiktok");
  const [rawText, setRawText] = useState("");
  const [quality, setQuality] = useState<QualityPref>("source");
  const [interval, setIntervalValue] = useState("60");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const parsedHandles = useMemo(() => parseBulkHandles(rawText), [rawText]);
  const enabledPlatforms = platforms.filter((p) => p.is_enabled);
  const planExpired = !canRecord || isPlanExpired || planTier === "expired";
  const remainingSlots = planExpired
    ? 0
    : isUnlimited
      ? null
      : Math.max(0, maxTargets - targetsCount);
  const atQuotaLimit = planExpired || (remainingSlots !== null && remainingSlots <= 0);

  async function submit() {
    if (submitting || parsedHandles.length === 0 || atQuotaLimit) return;
    setSubmitting(true);
    setError(null);
    try {
      const res = await targetsRepository.createBulk({
        platform,
        usernames: parsedHandles,
        quality_pref: quality,
        check_interval_seconds: Number(interval),
      });
      toast.success(
        isAdmin
          ? tr("targets.bulkSuccess")
              .replace("{created}", String(res.created_count))
              .replace("{existing}", String(res.existing_count))
          : tr("targetDialog.bulkSuccessChannels", {
              created: res.created_count,
              existing: res.existing_count,
            }),
      );
      setOpen(false);
      setRawText("");
      onCreated();
    } catch (err) {
      setError(err);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogTrigger asChild>
          <Button type="button" size="sm" variant="outline">
            <ListPlus className="h-3.5 w-3.5" aria-hidden="true" /> {tr("targets.bulkButton")}
          </Button>
        </DialogTrigger>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>
              {isAdmin ? tr("targets.bulkTitle") : tr("targetDialog.bulkTitle")}
            </DialogTitle>
            <DialogDescription>{tr("targets.bulkDescription")}</DialogDescription>
          </DialogHeader>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
            className="space-y-3"
          >
            {isAdmin || enabledPlatforms.length > 1 ? (
              <div className="space-y-1.5">
                <Label htmlFor="bulk-target-platform">{tr("targetDialog.platform")}</Label>
                <Select value={platform} onValueChange={setPlatform}>
                  <SelectTrigger id="bulk-target-platform">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {(enabledPlatforms.length > 0
                      ? enabledPlatforms
                      : [{ code: "tiktok", display_name: "TikTok", is_enabled: true }]
                    ).map((p) => (
                      <SelectItem key={p.code} value={p.code}>
                        {p.display_name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            ) : null}
            <div className="space-y-1.5">
              <Label htmlFor="bulk-target-usernames">
                {isAdmin ? "Handles / URLs" : tr("targetDialog.bulkHandlesLabel")}
              </Label>
              <textarea
                id="bulk-target-usernames"
                name="handles"
                dir="ltr"
                rows={6}
                spellCheck={false}
                value={rawText}
                onChange={(e) => setRawText(e.target.value)}
                placeholder={tr("targets.bulkPlaceholder")}
                className="w-full rounded-[10px] border border-input bg-input-bg px-3.5 py-2.5 font-mono text-xs text-foreground shadow-(--shadow-input) placeholder:text-text-muted hover:border-border-hover focus-visible:border-ring focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35"
              />
              <p className="text-[11px] tabular-nums text-muted-foreground">
                {isAdmin
                  ? tr("targets.bulkCount").replace("{n}", String(parsedHandles.length))
                  : tr("targetDialog.bulkDetected", { n: parsedHandles.length })}
                {remainingSlots !== null
                  ? ` · ${tr("targetDialog.bulkRemaining", { n: remainingSlots, max: maxTargets })}`
                  : ""}
              </p>
              {atQuotaLimit ? (
                <div className="flex items-center justify-between gap-2 rounded-md border border-warn/40 bg-warn/10 px-3 py-2 text-xs text-warn">
                  <span>
                    {planExpired && !billingVisible && freeCheckinEnabled
                      ? tr("checkin.expiredDialogNote", { days: freeCheckinDays })
                      : billingVisible
                        ? tr("targetDialog.bulkQuotaBilling", {
                            used: targetsCount,
                            max: maxTargets,
                            plan:
                              planTier === "free"
                                ? tr("plan.free")
                                : planTier === "unlimited"
                                  ? tr("plan.unlimited")
                                  : planTier === "expired"
                                    ? tr("shell.planExpiredShort")
                                    : planTier.toUpperCase(),
                          })
                        : tr("targetDialog.bulkQuotaNoBilling", {
                            used: targetsCount,
                            max: maxTargets,
                          })}
                  </span>
                  {planExpired && !billingVisible && freeCheckinEnabled ? (
                    <button
                      type="button"
                      onClick={() => {
                        setOpen(false);
                        setRenewOpen(true);
                      }}
                      className="shrink-0 font-semibold underline underline-offset-2 hover:opacity-80"
                    >
                      {tr("checkin.renewNowShort")}
                    </button>
                  ) : null}
                </div>
              ) : null}
            </div>
            {isAdmin ? (
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="bulk-target-quality">Quality</Label>
                  <Select value={quality} onValueChange={(v) => setQuality(v as QualityPref)}>
                    <SelectTrigger id="bulk-target-quality">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="source">source</SelectItem>
                      <SelectItem value="fhd">fhd (1080p)</SelectItem>
                      <SelectItem value="hd">hd (720p)</SelectItem>
                      <SelectItem value="sd">sd</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="bulk-target-interval">Check interval</Label>
                  <Select value={interval} onValueChange={setIntervalValue}>
                    <SelectTrigger id="bulk-target-interval">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="30">30s</SelectItem>
                      <SelectItem value="60">60s</SelectItem>
                      <SelectItem value="120">2m</SelectItem>
                      <SelectItem value="300">5m</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>
            ) : null}
            <InlineApiError error={error} />
            <DialogFooter>
              <Button
                type="button"
                variant="ghost"
                onClick={() => setOpen(false)}
                disabled={submitting}
              >
                {tr("common.cancel")}
              </Button>
              <Button
                type="submit"
                disabled={submitting || parsedHandles.length === 0 || atQuotaLimit}
              >
                {submitting ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                ) : null}
                {isAdmin
                  ? tr("targets.bulkSubmit").replace("{n}", String(parsedHandles.length))
                  : tr("targetDialog.bulkSubmitChannels", { n: parsedHandles.length })}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      {renewOpen ? (
        <Suspense fallback={null}>
          <LazyFreeRenewalDialog
            open={renewOpen}
            onOpenChange={setRenewOpen}
            onRenewed={() => onCreated()}
          />
        </Suspense>
      ) : null}
    </>
  );
}
