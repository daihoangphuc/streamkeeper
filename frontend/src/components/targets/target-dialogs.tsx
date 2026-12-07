import { Link } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import { Compass, ListPlus, Loader2, Plus } from "lucide-react";
import { lazyToast as toast } from "@/lib/lazy-toast";

import { InlineApiError } from "@/components/load-error";
import { API_LIMITS, type PlatformOut, type QualityPref } from "@/lib/api-types";
import { targetsRepository } from "@/lib/repositories/targets";
import { useLang, useT } from "@/lib/i18n";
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

export function AddTargetDialog({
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
  const vi = useLang() === "vi";
  const { isAdmin, isUnlimited, canRecord, isPlanExpired } = useCurrentUser();
  const { billingVisible } = useBillingVisibility();
  const [open, setOpen] = useState(false);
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
      const intervalSeconds = Number(interval);
      if (quality !== created.quality_pref || intervalSeconds !== created.check_interval_seconds) {
        await targetsRepository.update(created.id, {
          quality_pref: quality,
          check_interval_seconds: intervalSeconds,
        });
      }
      setOpen(false);
      setUsername("");
      onCreated();
    } catch (err) {
      setError(err);
    } finally {
      setSubmitting(false);
    }
  }

  const enabledPlatforms = platforms.filter((p) => p.is_enabled);

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button type="button" size="sm">
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />{" "}
          {isAdmin ? (vi ? "Thêm target" : "Add target") : vi ? "Thêm kênh" : "Add channel"}
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {isAdmin
              ? vi
                ? "Thêm target mới"
                : "Add target"
              : vi
                ? "Thêm kênh mới"
                : "Add channel"}
          </DialogTitle>
          <DialogDescription>
            {vi
              ? "Nhập trực tiếp username của streamer để thêm ngay vào danh sách theo dõi."
              : "Enter the streamer's handle directly to start monitoring."}
          </DialogDescription>
        </DialogHeader>
        <div className="flex items-center justify-between gap-2 rounded-md border border-primary/20 bg-primary/5 p-2.5 text-[11px] text-muted-foreground">
          <span>
            {vi
              ? "Chưa biết username chính xác? Bạn có thể tìm kiếm theo từ khóa."
              : "Unsure of the exact handle? Search by keyword instead."}
          </span>
          <Link
            to="/discovery"
            className="flex shrink-0 items-center gap-1 font-medium text-primary hover:underline"
            onClick={() => setOpen(false)}
          >
            <span>{vi ? "Sang Khám phá" : "Open Discovery"}</span>
            <Compass className="h-3 w-3" aria-hidden="true" />
          </Link>
        </div>
        {atQuotaLimit ? (
          <div className="flex items-center justify-between gap-2 rounded-md border border-warn/40 bg-warn/10 px-3 py-2 text-xs text-warn">
            <span>
              {planExpired ? (
                billingVisible ? (
                  vi ? (
                    "Gói dùng thử / đăng ký của bạn đã hết hạn. Vui lòng nâng cấp lên Pro hoặc Studio để thêm kênh mới."
                  ) : (
                    "Your trial or subscription has expired. Upgrade to Pro or Studio to add channels."
                  )
                ) : vi ? (
                  "Thời gian trải nghiệm 7 ngày của bạn đã hết hạn. Vui lòng liên hệ quản trị viên nếu bạn cần gia hạn để tiếp tục thêm kênh."
                ) : (
                  "Your 7-day free trial has expired. Please contact the administrator if you need an extension to add channels."
                )
              ) : billingVisible ? (
                vi ? (
                  <>
                    Đã đạt giới hạn {targetsCount}/{maxTargets} {isAdmin ? "targets" : "kênh"} của
                    gói{" "}
                    <span className="font-semibold uppercase">
                      {planTier === "free" ? "Trial" : planTier}
                    </span>
                    . Hãy xoá bớt {isAdmin ? "target" : "kênh"} hoặc nâng cấp gói để thêm mới.
                  </>
                ) : (
                  <>
                    Reached limit of {targetsCount}/{maxTargets} {isAdmin ? "targets" : "channels"}{" "}
                    on the{" "}
                    <span className="font-semibold uppercase">
                      {planTier === "free" ? "Trial" : planTier}
                    </span>{" "}
                    plan. Remove a {isAdmin ? "target" : "channel"} or upgrade to add more.
                  </>
                )
              ) : vi ? (
                <>
                  Đã đạt giới hạn {targetsCount}/{maxTargets} {isAdmin ? "targets" : "kênh"}. Hãy
                  xoá bớt {isAdmin ? "target" : "kênh"} để thêm mới.
                </>
              ) : (
                <>
                  Reached limit of {targetsCount}/{maxTargets} {isAdmin ? "targets" : "channels"}.
                  Remove a {isAdmin ? "target" : "channel"} to add a new one.
                </>
              )}
            </span>
            {billingVisible ? (
              <Link
                to="/pricing"
                onClick={() => setOpen(false)}
                className="shrink-0 font-semibold underline underline-offset-2 hover:opacity-80"
              >
                {vi ? "Xem bảng giá" : "View pricing"}
              </Link>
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
              <Label htmlFor="add-target-platform">{vi ? "Nền tảng" : "Platform"}</Label>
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
            <Label htmlFor="add-target-username">Username</Label>
            <Input
              id="add-target-username"
              name="username"
              autoComplete="off"
              spellCheck={false}
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="luna.streams"
              className="font-mono"
            />
            <p className="text-[11px] text-muted-foreground">
              {vi
                ? "Nhập @username của kênh cần theo dõi tự động 24/7."
                : "Enter the creator's @username to monitor 24/7."}
            </p>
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
                      {API_LIMITS.checkIntervalSeconds.min}s ({vi ? "tối thiểu" : "min"})
                    </SelectItem>
                    <SelectItem value="10">10s</SelectItem>
                    <SelectItem value="30">30s</SelectItem>
                    <SelectItem value="60">60s</SelectItem>
                    <SelectItem value="300">{vi ? "5 phút" : "5m"}</SelectItem>
                    <SelectItem value="900">{vi ? "15 phút" : "15m"}</SelectItem>
                    <SelectItem value={String(API_LIMITS.checkIntervalSeconds.max)}>
                      {vi ? "1 giờ (tối đa)" : "1h (max)"}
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
              {vi ? "Huỷ" : "Cancel"}
            </Button>
            <Button type="submit" disabled={submitting || !username.trim() || atQuotaLimit}>
              {submitting ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              ) : null}{" "}
              {isAdmin ? (vi ? "Thêm target" : "Add target") : vi ? "Thêm kênh" : "Add channel"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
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
  const vi = useLang() === "vi";
  const { isAdmin, isUnlimited, canRecord, isPlanExpired } = useCurrentUser();
  const { billingVisible } = useBillingVisibility();
  const [open, setOpen] = useState(false);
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
          : vi
            ? `Đã thêm ${res.created_count} kênh mới (${res.existing_count} kênh đã có).`
            : `Added ${res.created_count} new channels (${res.existing_count} already tracked).`,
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
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button type="button" size="sm" variant="outline">
          <ListPlus className="h-3.5 w-3.5" aria-hidden="true" /> {tr("targets.bulkButton")}
        </Button>
      </DialogTrigger>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {isAdmin
              ? tr("targets.bulkTitle")
              : vi
                ? "Thêm nhiều kênh cùng lúc"
                : "Add multiple channels"}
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
              <Label htmlFor="bulk-target-platform">{vi ? "Nền tảng" : "Platform"}</Label>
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
              {isAdmin
                ? "Handles / URLs"
                : vi
                  ? "Danh sách @username hoặc liên kết TikTok"
                  : "Handles or TikTok URLs"}
            </Label>
            <textarea
              id="bulk-target-usernames"
              name="handles"
              rows={6}
              spellCheck={false}
              value={rawText}
              onChange={(e) => setRawText(e.target.value)}
              placeholder={tr("targets.bulkPlaceholder")}
              className="w-full rounded-md border border-border bg-surface px-3 py-2 font-mono text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
            <p className="text-[11px] tabular-nums text-muted-foreground">
              {isAdmin
                ? tr("targets.bulkCount").replace("{n}", String(parsedHandles.length))
                : vi
                  ? `Đã nhận diện ${parsedHandles.length} tên kênh hợp lệ`
                  : `Detected ${parsedHandles.length} valid handles`}
              {remainingSlots !== null
                ? vi
                  ? ` · Còn ${remainingSlots}/${maxTargets} kênh trống`
                  : ` · ${remainingSlots}/${maxTargets} remaining`
                : ""}
            </p>
            {atQuotaLimit ? (
              <div className="rounded-md border border-warn/40 bg-warn/10 px-3 py-2 text-xs text-warn">
                {billingVisible
                  ? vi
                    ? `Đã đạt giới hạn ${targetsCount}/${maxTargets} ${isAdmin ? "targets" : "kênh"} của gói ${planTier.toUpperCase()}.`
                    : `Reached limit of ${targetsCount}/${maxTargets} ${isAdmin ? "targets" : "channels"} on the ${planTier.toUpperCase()} plan.`
                  : vi
                    ? `Đã đạt giới hạn ${targetsCount}/${maxTargets} ${isAdmin ? "targets" : "kênh"}.`
                    : `Reached limit of ${targetsCount}/${maxTargets} ${isAdmin ? "targets" : "channels"}.`}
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
                    <SelectItem value="120">2 phút</SelectItem>
                    <SelectItem value="300">5 phút</SelectItem>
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
                : vi
                  ? `Thêm ${parsedHandles.length} kênh`
                  : `Add ${parsedHandles.length} channels`}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
