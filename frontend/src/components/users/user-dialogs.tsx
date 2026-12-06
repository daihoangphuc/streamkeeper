import { useEffect, useRef, useState } from "react";
import { AlertTriangle, Edit2, GitMerge, Info, Loader2, UserPlus } from "lucide-react";

import type { UserAdminItem, UserCreateIn, UserUpdateIn } from "@/lib/repositories/users";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

function toDateInputValue(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toISOString().slice(0, 10);
}

function addDaysToDateInput(current: string, days: number): string {
  const base = current ? new Date(`${current}T00:00:00.000Z`) : new Date();
  const safeBase = Number.isNaN(base.getTime()) ? new Date() : base;
  safeBase.setUTCDate(safeBase.getUTCDate() + days);
  return safeBase.toISOString().slice(0, 10);
}

function parsePlanInputs(
  overrideStr: string,
  expiresDate: string,
  lang: string,
): { ok: true; override: number | null; expiresIso: string | null } | { ok: false; error: string } {
  let override: number | null = null;
  const trimmedOverride = overrideStr.trim();
  if (trimmedOverride) {
    const num = Number(trimmedOverride);
    if (!Number.isInteger(num) || num < 0 || num > 10000) {
      return {
        ok: false,
        error:
          lang === "vi"
            ? "Giới hạn target tùy chỉnh phải là số nguyên từ 0 đến 10000."
            : "Target override must be an integer between 0 and 10000.",
      };
    }
    override = num;
  }
  const expiresIso = expiresDate.trim() ? `${expiresDate.trim()}T23:59:59.000Z` : null;
  return { ok: true, override, expiresIso };
}

export function CreateUserDialog({
  open,
  onOpenChange,
  lang,
  loading,
  onSubmit,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  lang: string;
  loading: boolean;
  onSubmit: (payload: UserCreateIn) => void;
}) {
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [role, setRole] = useState("member");
  const [planTier, setPlanTier] = useState("free");
  const [overrideStr, setOverrideStr] = useState("");
  const [expiresDate, setExpiresDate] = useState("");
  const [storageChannelId, setStorageChannelId] = useState("");
  const [formError, setFormError] = useState<string | null>(null);

  const emailRef = useRef<HTMLInputElement>(null);
  const overrideRef = useRef<HTMLInputElement>(null);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    if (!email.trim() || !email.includes("@")) {
      setFormError(
        lang === "vi"
          ? "Vui lòng nhập địa chỉ email hợp lệ."
          : "Please enter a valid email address.",
      );
      emailRef.current?.focus();
      return;
    }
    const parsed = parsePlanInputs(overrideStr, expiresDate, lang);
    if (!parsed.ok) {
      setFormError(parsed.error);
      overrideRef.current?.focus();
      return;
    }
    onSubmit({
      email: email.trim(),
      name: name.trim() ? name.trim() : null,
      role,
      plan_tier: planTier,
      max_targets_override: parsed.override,
      plan_expires_at: parsed.expiresIso,
      storage_channel_id: storageChannelId.trim() ? storageChannelId.trim() : null,
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <UserPlus className="h-5 w-5 text-primary" aria-hidden="true" />
            {lang === "vi" ? "Thêm người dùng mới" : "Add New User"}
          </DialogTitle>
          <DialogDescription>
            {lang === "vi"
              ? "Cấp trước tài khoản và phân quyền cho người dùng đăng nhập bằng Google."
              : "Pre-provision an account and role for a user signing in with Google."}
          </DialogDescription>
        </DialogHeader>

        <form noValidate onSubmit={handleSubmit} className="space-y-4 py-2">
          <div className="space-y-1.5">
            <Label htmlFor="create-email">
              Email <span className="text-destructive">*</span>
            </Label>
            <Input
              ref={emailRef}
              id="create-email"
              name="email"
              type="email"
              autoComplete="off"
              spellCheck={false}
              required
              placeholder="user@example.com…"
              value={email}
              onChange={(e) => {
                setEmail(e.target.value);
                if (formError) setFormError(null);
              }}
            />
            <p className="text-[11px] text-muted-foreground">
              {lang === "vi"
                ? "Người dùng sẽ đăng nhập bằng tài khoản Google có cùng email này."
                : "The user will log in using a Google account matching this email."}
            </p>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="create-name">
              {lang === "vi" ? "Họ và tên (Tùy chọn)" : "Full Name (Optional)"}
            </Label>
            <Input
              id="create-name"
              name="name"
              autoComplete="off"
              placeholder={lang === "vi" ? "Nguyễn Văn A…" : "John Doe…"}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="create-role">{lang === "vi" ? "Vai trò" : "Role"}</Label>
              <Select
                value={role}
                onValueChange={(nextRole) => {
                  setRole(nextRole);
                  if (nextRole === "admin") setPlanTier("unlimited");
                }}
              >
                <SelectTrigger id="create-role">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="member">User</SelectItem>
                  <SelectItem value="admin">Admin</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="create-plan">{lang === "vi" ? "Gói dịch vụ" : "Plan Tier"}</Label>
              <Select value={planTier} onValueChange={setPlanTier}>
                <SelectTrigger id="create-plan">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="free">
                    {lang === "vi" ? "Dùng thử 7 ngày (2 targets)" : "Free Trial (7d · 2 targets)"}
                  </SelectItem>
                  <SelectItem value="pro">Pro (10 · MP4)</SelectItem>
                  <SelectItem value="studio">Studio (35 · MP4)</SelectItem>
                  <SelectItem value="unlimited">Unlimited (∞ · Admin)</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="create-override">
                {lang === "vi" ? "Target tuỳ chỉnh" : "Max Targets Override"}
              </Label>
              <Input
                ref={overrideRef}
                id="create-override"
                name="maxTargetsOverride"
                type="number"
                inputMode="numeric"
                min={0}
                max={10000}
                placeholder={lang === "vi" ? "Theo gói mặc định" : "Default by plan"}
                value={overrideStr}
                onChange={(e) => {
                  setOverrideStr(e.target.value);
                  if (formError) setFormError(null);
                }}
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="create-expires">{lang === "vi" ? "Hạn gói" : "Plan Expiry"}</Label>
              <div className="flex items-center gap-1.5">
                <Input
                  id="create-expires"
                  name="planExpiresAt"
                  type="date"
                  value={expiresDate}
                  onChange={(e) => setExpiresDate(e.target.value)}
                  className="flex-1"
                />
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() => setExpiresDate((prev) => addDaysToDateInput(prev, 30))}
                >
                  +30d
                </Button>
              </div>
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="create-storage-channel">
              {lang === "vi" ? "Mã kênh lưu trữ riêng (tuỳ chọn)" : "Storage Channel ID (optional)"}
            </Label>
            <Input
              id="create-storage-channel"
              name="storageChannelId"
              inputMode="numeric"
              autoComplete="off"
              spellCheck={false}
              placeholder="-100…"
              value={storageChannelId}
              onChange={(e) => setStorageChannelId(e.target.value)}
            />
          </div>

          {formError ? (
            <div
              role="alert"
              className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            >
              {formError}
            </div>
          ) : null}

          <div className="flex items-start gap-2.5 rounded-md border border-signal/20 bg-signal/5 p-3 text-xs text-muted-foreground">
            <Info className="mt-0.5 h-4 w-4 shrink-0 text-signal" aria-hidden="true" />
            <span>
              {lang === "vi"
                ? "Tài khoản sau khi tạo sẽ ở trạng thái 'Chờ đăng nhập'. Khi người dùng đăng nhập tại /login lần đầu, hệ thống sẽ tự động liên kết tài khoản."
                : "The created account will be in 'Pending login' status until the user logs in for the first time via /login."}
            </span>
          </div>

          <DialogFooter className="pt-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
              disabled={loading}
            >
              {lang === "vi" ? "Hủy" : "Cancel"}
            </Button>
            <Button type="submit" disabled={loading}>
              {loading && <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />}
              {lang === "vi" ? "Thêm người dùng" : "Add User"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function toUiRole(user: UserAdminItem): "admin" | "member" {
  return user.is_admin ||
    user.role === "owner" ||
    user.role === "admin" ||
    Boolean(user.is_env_admin)
    ? "admin"
    : "member";
}

export function EditUserDialog({
  user,
  open,
  onOpenChange,
  lang,
  isSelf,
  loading,
  onSubmit,
}: {
  user: UserAdminItem;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  lang: string;
  isSelf: boolean;
  loading: boolean;
  onSubmit: (payload: UserUpdateIn) => void;
}) {
  const initialUiRole = toUiRole(user);
  const roleLocked = isSelf || Boolean(user.is_env_admin);

  const [name, setName] = useState(user.name || "");
  const [role, setRole] = useState<"admin" | "member">(initialUiRole);
  const [planTier, setPlanTier] = useState(user.configured_plan_tier || user.plan_tier || "free");
  const [overrideStr, setOverrideStr] = useState(
    user.max_targets_override !== null && user.max_targets_override !== undefined
      ? String(user.max_targets_override)
      : "",
  );
  const [expiresDate, setExpiresDate] = useState(toDateInputValue(user.plan_expires_at));
  const [storageChannelId, setStorageChannelId] = useState(user.storage_channel_id || "");
  const [isSuspended, setIsSuspended] = useState(Boolean(user.is_suspended));
  const [suspendedReason, setSuspendedReason] = useState(user.suspended_reason || "");
  const [formError, setFormError] = useState<string | null>(null);
  const overrideRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setName(user.name || "");
    setRole(toUiRole(user));
    setPlanTier(user.configured_plan_tier || user.plan_tier || "free");
    setOverrideStr(
      user.max_targets_override !== null && user.max_targets_override !== undefined
        ? String(user.max_targets_override)
        : "",
    );
    setExpiresDate(toDateInputValue(user.plan_expires_at));
    setStorageChannelId(user.storage_channel_id || "");
    setIsSuspended(Boolean(user.is_suspended));
    setSuspendedReason(user.suspended_reason || "");
    setFormError(null);
  }, [user, open]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    const parsed = parsePlanInputs(overrideStr, expiresDate, lang);
    if (!parsed.ok) {
      setFormError(parsed.error);
      overrideRef.current?.focus();
      return;
    }
    const payload: UserUpdateIn = {
      name: name.trim() ? name.trim() : null,
      plan_tier: planTier,
      max_targets_override: parsed.override,
      plan_expires_at: parsed.expiresIso,
      storage_channel_id: storageChannelId.trim() ? storageChannelId.trim() : null,
    };
    if (!roleLocked) {
      payload.is_suspended = isSuspended;
      payload.suspended_reason =
        isSuspended && suspendedReason.trim() ? suspendedReason.trim() : null;
    }
    if (role !== initialUiRole) {
      payload.role = role;
    }
    onSubmit(payload);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Edit2 className="h-5 w-5 text-primary" aria-hidden="true" />
            {lang === "vi" ? "Chỉnh sửa người dùng" : "Edit User"}
          </DialogTitle>
          <DialogDescription className="truncate">{user.email}</DialogDescription>
        </DialogHeader>

        <form noValidate onSubmit={handleSubmit} className="space-y-4 py-2">
          <div className="space-y-1.5">
            <Label htmlFor="edit-name">{lang === "vi" ? "Họ và tên" : "Full Name"}</Label>
            <Input
              id="edit-name"
              name="name"
              autoComplete="off"
              placeholder={lang === "vi" ? "Nguyễn Văn A…" : "John Doe…"}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="edit-role">{lang === "vi" ? "Vai trò" : "Role"}</Label>
              <Select
                value={role}
                onValueChange={(nextRole) => {
                  const normalized = nextRole === "admin" ? "admin" : "member";
                  setRole(normalized);
                  if (normalized === "admin") setPlanTier("unlimited");
                }}
                disabled={roleLocked}
              >
                <SelectTrigger id="edit-role">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="member">User</SelectItem>
                  <SelectItem value="admin">Admin</SelectItem>
                </SelectContent>
              </Select>
              {roleLocked ? (
                <p className="text-[10px] text-muted-foreground">
                  {user.is_env_admin
                    ? lang === "vi"
                      ? "Cố định bởi biến môi trường ADMIN_EMAILS"
                      : "Locked by ADMIN_EMAILS environment setting"
                    : lang === "vi"
                      ? "Không thể tự đổi vai trò của chính bạn"
                      : "Cannot change your own role"}
                </p>
              ) : null}
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="edit-plan">{lang === "vi" ? "Gói dịch vụ" : "Plan Tier"}</Label>
              <Select value={planTier} onValueChange={setPlanTier}>
                <SelectTrigger id="edit-plan">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="free">
                    {lang === "vi" ? "Dùng thử 7 ngày (2 targets)" : "Free Trial (7d · 2 targets)"}
                  </SelectItem>
                  <SelectItem value="pro">Pro (10 · MP4)</SelectItem>
                  <SelectItem value="studio">Studio (35 · MP4)</SelectItem>
                  <SelectItem value="unlimited">Unlimited (∞ · Admin)</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="edit-override">
                {lang === "vi" ? "Target tuỳ chỉnh (0 = ∞)" : "Max Targets Override"}
              </Label>
              <Input
                ref={overrideRef}
                id="edit-override"
                name="maxTargetsOverride"
                type="number"
                inputMode="numeric"
                min={0}
                max={10000}
                placeholder={lang === "vi" ? "Theo gói mặc định" : "Default by plan"}
                value={overrideStr}
                onChange={(e) => {
                  setOverrideStr(e.target.value);
                  if (formError) setFormError(null);
                }}
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="edit-expires">{lang === "vi" ? "Hạn gói" : "Plan Expiry"}</Label>
              <div className="flex items-center gap-1.5">
                <Input
                  id="edit-expires"
                  name="planExpiresAt"
                  type="date"
                  value={expiresDate}
                  onChange={(e) => setExpiresDate(e.target.value)}
                  className="flex-1"
                />
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() => setExpiresDate((prev) => addDaysToDateInput(prev, 30))}
                >
                  +30d
                </Button>
                {expiresDate ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() => setExpiresDate("")}
                  >
                    {lang === "vi" ? "Xoá" : "Clear"}
                  </Button>
                ) : null}
              </div>
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="edit-storage-channel">
              {lang === "vi" ? "Mã kênh lưu trữ riêng" : "Storage Channel ID"}
            </Label>
            <Input
              id="edit-storage-channel"
              name="storageChannelId"
              inputMode="numeric"
              autoComplete="off"
              spellCheck={false}
              placeholder="-100…"
              value={storageChannelId}
              onChange={(e) => setStorageChannelId(e.target.value)}
            />
          </div>

          {!roleLocked ? (
            <div className="space-y-2 rounded-md border border-destructive/25 bg-destructive/5 p-3">
              <label className="flex cursor-pointer items-center gap-2 text-xs font-semibold text-destructive">
                <Checkbox
                  checked={isSuspended}
                  onCheckedChange={(v) => setIsSuspended(Boolean(v))}
                  disabled={loading}
                />
                {lang === "vi" ? "Tạm khóa tài khoản này (Suspend)" : "Suspend this account"}
              </label>
              {isSuspended ? (
                <div>
                  <label htmlFor="edit-user-suspended-reason" className="sr-only">
                    {lang === "vi" ? "Lý do tạm khóa" : "Suspension reason"}
                  </label>
                  <Input
                    id="edit-user-suspended-reason"
                    name="suspendedReason"
                    autoComplete="off"
                    placeholder={
                      lang === "vi" ? "Lý do tạm khóa (tuỳ chọn)…" : "Suspension reason (optional)…"
                    }
                    value={suspendedReason}
                    onChange={(e) => setSuspendedReason(e.target.value)}
                    disabled={loading}
                  />
                </div>
              ) : null}
            </div>
          ) : null}

          {formError ? (
            <div
              role="alert"
              className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            >
              {formError}
            </div>
          ) : null}

          <DialogFooter className="pt-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
              disabled={loading}
            >
              {lang === "vi" ? "Hủy" : "Cancel"}
            </Button>
            <Button type="submit" disabled={loading}>
              {loading && <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />}
              {lang === "vi" ? "Lưu thay đổi" : "Save Changes"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export interface MergeUserCandidate {
  id: string;
  email: string;
  name?: string | null;
  isSelf?: boolean;
}

export function MergeUserDialog({
  sourceUser,
  candidateTargets,
  defaultTargetId,
  open,
  onOpenChange,
  lang,
  loading,
  onSubmit,
}: {
  sourceUser: UserAdminItem;
  candidateTargets: MergeUserCandidate[];
  defaultTargetId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  lang: string;
  loading: boolean;
  onSubmit: (targetUserId: string) => void;
}) {
  const [targetUserId, setTargetUserId] = useState(
    defaultTargetId || candidateTargets[0]?.id || "",
  );

  useEffect(() => {
    setTargetUserId(defaultTargetId || candidateTargets[0]?.id || "");
  }, [open, sourceUser.id, defaultTargetId, candidateTargets]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!targetUserId) return;
    onSubmit(targetUserId);
  };

  return (
    <Dialog open={open} onOpenChange={(next) => (loading ? null : onOpenChange(next))}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <GitMerge className="h-5 w-5 text-signal" aria-hidden="true" />
            {lang === "vi" ? "Gộp dữ liệu & Xóa tài khoản" : "Merge Data & Delete Account"}
          </DialogTitle>
          <DialogDescription>
            {lang === "vi"
              ? `Chuyển toàn bộ dữ liệu từ ${sourceUser.email} (${sourceUser.targets_count} targets · ${sourceUser.recordings_count} bản ghi) sang tài khoản đích rồi xóa tài khoản cũ.`
              : `Transfer all data from ${sourceUser.email} (${sourceUser.targets_count} targets · ${sourceUser.recordings_count} recordings) to the destination account and delete the old account.`}
          </DialogDescription>
        </DialogHeader>

        <form noValidate onSubmit={handleSubmit} className="space-y-4 py-2">
          <div className="space-y-1.5">
            <Label htmlFor="merge-target">
              {lang === "vi" ? "Tài khoản đích nhận dữ liệu" : "Destination Account"}
            </Label>
            <Select value={targetUserId} onValueChange={setTargetUserId} disabled={loading}>
              <SelectTrigger id="merge-target">
                <SelectValue
                  placeholder={lang === "vi" ? "Chọn tài khoản đích…" : "Select destination…"}
                />
              </SelectTrigger>
              <SelectContent>
                {candidateTargets.map((candidate) => (
                  <SelectItem key={candidate.id} value={candidate.id}>
                    {candidate.email}
                    {candidate.isSelf ? (lang === "vi" ? " (Bạn)" : " (You)") : ""}
                    {candidate.name ? ` — ${candidate.name}` : ""}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="flex items-start gap-2.5 rounded-md border border-signal/25 bg-signal/5 p-3 text-xs text-muted-foreground">
            <Info className="mt-0.5 h-4 w-4 shrink-0 text-signal" aria-hidden="true" />
            <span>
              {lang === "vi"
                ? "Toàn bộ target đang theo dõi, bản ghi video, webhook, lịch sử thanh toán và cấu hình kênh lưu trữ riêng (nếu tài khoản đích chưa có) sẽ được chuyển nguyên vẹn sang tài khoản đích."
                : "All watched targets, video recordings, webhooks, billing history, and cloud storage channel config (if destination has none) will be transferred intact to the destination account."}
            </span>
          </div>

          <div className="flex items-start gap-2.5 rounded-md border border-destructive/30 bg-destructive/10 p-3 text-xs text-destructive">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <span>
              {lang === "vi"
                ? `Tài khoản ${sourceUser.email} sẽ bị xóa vĩnh viễn và API Key (nếu có) sẽ bị vô hiệu hóa ngay lập tức.`
                : `Account ${sourceUser.email} will be permanently deleted and its API Key (if any) will be immediately revoked.`}
            </span>
          </div>

          <DialogFooter className="pt-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
              disabled={loading}
            >
              {lang === "vi" ? "Hủy" : "Cancel"}
            </Button>
            <Button type="submit" variant="destructive" disabled={loading || !targetUserId}>
              {loading && <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />}
              {lang === "vi" ? "Gộp dữ liệu & Xóa tài khoản" : "Merge Data & Delete Account"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
