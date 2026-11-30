import { Link } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import { Compass, ListPlus, Loader2, Plus } from "lucide-react";
import { toast } from "sonner";

import { InlineApiError } from "@/components/load-error";
import { API_LIMITS, type PlatformOut, type QualityPref } from "@/lib/api-types";
import { targetsRepository } from "@/lib/repositories";
import { useLang, useT } from "@/lib/i18n";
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
  const { isAdmin } = useCurrentUser();
  const [open, setOpen] = useState(false);
  const [platform, setPlatform] = useState("tiktok");
  const [username, setUsername] = useState("");
  const [quality, setQuality] = useState<QualityPref>("source");
  const [interval, setIntervalValue] = useState("60");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const atQuotaLimit = maxTargets > 0 && targetsCount >= maxTargets;

  async function submit() {
    if (submitting || atQuotaLimit) return;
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
        <Button size="sm">
          <Plus className="h-3.5 w-3.5" /> Add target
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Add target</DialogTitle>
          <DialogDescription>
            Nhập trực tiếp username của streamer để thêm ngay vào danh sách theo dõi.
          </DialogDescription>
        </DialogHeader>
        <div className="rounded-md border border-primary/20 bg-primary/5 p-2.5 text-[11px] text-muted-foreground flex items-center justify-between gap-2">
          <span>Chưa biết username chính xác? Bạn có thể tìm kiếm theo từ khóa.</span>
          <Link
            to="/discovery"
            className="text-primary hover:underline font-medium shrink-0 flex items-center gap-1"
            onClick={() => setOpen(false)}
          >
            <span>Sang Discovery</span>
            <Compass className="h-3 w-3" />
          </Link>
        </div>
        {atQuotaLimit ? (
          <div className="flex items-center justify-between gap-2 rounded-md border border-warn/40 bg-warn/10 px-3 py-2 text-xs text-warn">
            <span>
              Đã đạt giới hạn {targetsCount}/{maxTargets} targets của gói{" "}
              <span className="font-mono font-semibold uppercase">{planTier}</span>. Hãy xoá bớt
              target hoặc nâng cấp gói để thêm mới.
            </span>
            <Link
              to="/pricing"
              onClick={() => setOpen(false)}
              className="shrink-0 font-semibold underline underline-offset-2 hover:opacity-80"
            >
              Xem bảng giá
            </Link>
          </div>
        ) : null}
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label>Platform</Label>
            <Select value={platform} onValueChange={setPlatform}>
              <SelectTrigger>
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
          <div className="space-y-1.5">
            <Label htmlFor="add-target-username">Username</Label>
            <Input
              id="add-target-username"
              autoFocus
              autoComplete="off"
              spellCheck={false}
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && username.trim() && !submitting) void submit();
              }}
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
                <Label>Quality</Label>
                <Select value={quality} onValueChange={(v) => setQuality(v as QualityPref)}>
                  <SelectTrigger>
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
                <Label>Check interval</Label>
                <Select value={interval} onValueChange={setIntervalValue}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={String(API_LIMITS.checkIntervalSeconds.min)}>
                      {API_LIMITS.checkIntervalSeconds.min}s (tối thiểu)
                    </SelectItem>
                    <SelectItem value="10">10s</SelectItem>
                    <SelectItem value="30">30s</SelectItem>
                    <SelectItem value="60">60s</SelectItem>
                    <SelectItem value="300">5 phút</SelectItem>
                    <SelectItem value="900">15 phút</SelectItem>
                    <SelectItem value={String(API_LIMITS.checkIntervalSeconds.max)}>
                      1 giờ (tối đa)
                    </SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>
          ) : null}
          <InlineApiError error={error} />
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={() => setOpen(false)} disabled={submitting}>
            Cancel
          </Button>
          <Button onClick={submit} disabled={submitting || !username.trim() || atQuotaLimit}>
            {submitting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null} Add target
          </Button>
        </DialogFooter>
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
  const { isAdmin } = useCurrentUser();
  const [open, setOpen] = useState(false);
  const [platform, setPlatform] = useState("tiktok");
  const [rawText, setRawText] = useState("");
  const [quality, setQuality] = useState<QualityPref>("source");
  const [interval, setIntervalValue] = useState("60");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const parsedHandles = useMemo(() => parseBulkHandles(rawText), [rawText]);
  const enabledPlatforms = platforms.filter((p) => p.is_enabled);
  const remainingSlots = maxTargets > 0 ? Math.max(0, maxTargets - targetsCount) : null;
  const atQuotaLimit = remainingSlots !== null && remainingSlots <= 0;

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
        tr("targets.bulkSuccess")
          .replace("{created}", String(res.created_count))
          .replace("{existing}", String(res.existing_count)),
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
        <Button size="sm" variant="outline">
          <ListPlus className="h-3.5 w-3.5" /> {tr("targets.bulkButton")}
        </Button>
      </DialogTrigger>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{tr("targets.bulkTitle")}</DialogTitle>
          <DialogDescription>{tr("targets.bulkDescription")}</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label>Platform</Label>
            <Select value={platform} onValueChange={setPlatform}>
              <SelectTrigger>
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
          <div className="space-y-1.5">
            <Label htmlFor="bulk-target-usernames">Handles / URLs</Label>
            <textarea
              id="bulk-target-usernames"
              rows={6}
              autoFocus
              spellCheck={false}
              value={rawText}
              onChange={(e) => setRawText(e.target.value)}
              placeholder={tr("targets.bulkPlaceholder")}
              className="w-full rounded-md border border-border bg-surface px-3 py-2 font-mono text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            />
            <p className="font-mono text-[11px] text-muted-foreground">
              {tr("targets.bulkCount").replace("{n}", String(parsedHandles.length))}
              {remainingSlots !== null
                ? ` · Còn ${remainingSlots}/${maxTargets} slot (gói ${planTier.toUpperCase()})`
                : ""}
            </p>
            {atQuotaLimit ? (
              <div className="rounded-md border border-warn/40 bg-warn/10 px-3 py-2 text-xs text-warn">
                Đã đạt giới hạn {targetsCount}/{maxTargets} targets của gói{" "}
                <span className="font-mono font-semibold uppercase">{planTier}</span>.
              </div>
            ) : null}
          </div>
          {isAdmin ? (
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label>Quality</Label>
                <Select value={quality} onValueChange={(v) => setQuality(v as QualityPref)}>
                  <SelectTrigger>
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
                <Label>Check interval</Label>
                <Select value={interval} onValueChange={setIntervalValue}>
                  <SelectTrigger>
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
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={() => setOpen(false)} disabled={submitting}>
            {tr("common.cancel")}
          </Button>
          <Button
            onClick={submit}
            disabled={submitting || parsedHandles.length === 0 || atQuotaLimit}
          >
            {submitting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
            {tr("targets.bulkSubmit").replace("{n}", String(parsedHandles.length))}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
