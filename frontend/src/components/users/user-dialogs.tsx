import { useState } from "react";
import { Edit2, Info, Loader2, UserPlus } from "lucide-react";
import { toast } from "sonner";

import type { UserAdminItem, UserCreateIn, UserUpdateIn } from "@/lib/repositories/users";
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
): { ok: true; override: number | null; expiresIso: string | null } | { ok: false } {
  let override: number | null = null;
  const trimmedOverride = overrideStr.trim();
  if (trimmedOverride) {
    const num = Number(trimmedOverride);
    if (!Number.isInteger(num) || num < 0 || num > 10000) {
      toast.error(
        lang === "vi"
          ? "Giới hạn target tùy chỉnh phải là số nguyên từ 0 đến 10000."
          : "Target override must be an integer between 0 and 10000.",
      );
      return { ok: false };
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
  const [telegramChatId, setTelegramChatId] = useState("");

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!email.trim() || !email.includes("@")) {
      toast.error(
        lang === "vi"
          ? "Vui lòng nhập địa chỉ email hợp lệ."
          : "Please enter a valid email address.",
      );
      return;
    }
    const parsed = parsePlanInputs(overrideStr, expiresDate, lang);
    if (!parsed.ok) return;
    onSubmit({
      email: email.trim(),
      name: name.trim() ? name.trim() : null,
      role,
      plan_tier: planTier,
      max_targets_override: parsed.override,
      plan_expires_at: parsed.expiresIso,
      telegram_chat_id: telegramChatId.trim() ? telegramChatId.trim() : null,
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <UserPlus className="h-5 w-5 text-primary" />
            {lang === "vi" ? "Thêm người dùng mới" : "Add New User"}
          </DialogTitle>
          <DialogDescription>
            {lang === "vi"
              ? "Cấp trước tài khoản và phân quyền cho người dùng đăng nhập bằng Auth0."
              : "Pre-provision account and role for user logging in via Auth0."}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4 py-2">
          <div className="space-y-1.5">
            <Label htmlFor="create-email">
              Email <span className="text-destructive">*</span>
            </Label>
            <Input
              id="create-email"
              type="email"
              required
              placeholder="user@example.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
            <p className="text-[11px] text-muted-foreground">
              {lang === "vi"
                ? "Người dùng sẽ đăng nhập bằng tài khoản Auth0/Google có cùng email này."
                : "The user will log in using an Auth0/Google account matching this email."}
            </p>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="create-name">
              {lang === "vi" ? "Họ và tên (Tùy chọn)" : "Full Name (Optional)"}
            </Label>
            <Input
              id="create-name"
              placeholder={lang === "vi" ? "Nguyễn Văn A" : "John Doe"}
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
                  if (nextRole === "owner" || nextRole === "admin") setPlanTier("unlimited");
                }}
              >
                <SelectTrigger id="create-role">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="member">Member</SelectItem>
                  <SelectItem value="operator">Operator</SelectItem>
                  <SelectItem value="admin">Admin</SelectItem>
                  <SelectItem value="owner">Owner</SelectItem>
                  <SelectItem value="viewer">Viewer</SelectItem>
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
                  <SelectItem value="free">Free (2 targets)</SelectItem>
                  <SelectItem value="pro">Pro (10 · MP4)</SelectItem>
                  <SelectItem value="unlimited">Unlimited (∞)</SelectItem>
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
                id="create-override"
                type="number"
                min={0}
                max={10000}
                placeholder={lang === "vi" ? "Theo gói mặc định" : "Default by plan"}
                value={overrideStr}
                onChange={(e) => setOverrideStr(e.target.value)}
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="create-expires">{lang === "vi" ? "Hạn gói" : "Plan Expiry"}</Label>
              <div className="flex items-center gap-1.5">
                <Input
                  id="create-expires"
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
            <Label htmlFor="create-telegram">Telegram Chat ID</Label>
            <Input
              id="create-telegram"
              placeholder="12345678"
              value={telegramChatId}
              onChange={(e) => setTelegramChatId(e.target.value)}
            />
          </div>

          <div className="rounded-md border border-signal/20 bg-signal/5 p-3 flex items-start gap-2.5 text-xs text-muted-foreground">
            <Info className="h-4 w-4 text-signal shrink-0 mt-0.5" />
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
              {loading && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              {lang === "vi" ? "Thêm người dùng" : "Add User"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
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
  const [name, setName] = useState(user.name || "");
  const [role, setRole] = useState(user.role || "member");
  const [planTier, setPlanTier] = useState(user.configured_plan_tier || user.plan_tier || "free");
  const [overrideStr, setOverrideStr] = useState(
    user.max_targets_override !== null && user.max_targets_override !== undefined
      ? String(user.max_targets_override)
      : "",
  );
  const [expiresDate, setExpiresDate] = useState(toDateInputValue(user.plan_expires_at));
  const [telegramChatId, setTelegramChatId] = useState(user.telegram_chat_id || "");

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const parsed = parsePlanInputs(overrideStr, expiresDate, lang);
    if (!parsed.ok) return;
    onSubmit({
      name: name.trim() ? name.trim() : null,
      role,
      plan_tier: planTier,
      max_targets_override: parsed.override,
      plan_expires_at: parsed.expiresIso,
      telegram_chat_id: telegramChatId.trim() ? telegramChatId.trim() : null,
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Edit2 className="h-5 w-5 text-primary" />
            {lang === "vi" ? "Chỉnh sửa người dùng" : "Edit User"}
          </DialogTitle>
          <DialogDescription className="truncate">{user.email}</DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4 py-2">
          <div className="space-y-1.5">
            <Label htmlFor="edit-name">{lang === "vi" ? "Họ và tên" : "Full Name"}</Label>
            <Input
              id="edit-name"
              placeholder={lang === "vi" ? "Nguyễn Văn A" : "John Doe"}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="edit-role">{lang === "vi" ? "Vai trò" : "Role"}</Label>
              <Select value={role} onValueChange={setRole} disabled={isSelf}>
                <SelectTrigger id="edit-role">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="member">Member</SelectItem>
                  <SelectItem value="operator">Operator</SelectItem>
                  <SelectItem value="admin">Admin</SelectItem>
                  <SelectItem value="owner">Owner</SelectItem>
                  <SelectItem value="viewer">Viewer</SelectItem>
                </SelectContent>
              </Select>
              {isSelf && (
                <p className="text-[10px] text-muted-foreground">
                  {lang === "vi"
                    ? "Không thể tự đổi vai trò của chính bạn"
                    : "Cannot change your own role"}
                </p>
              )}
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="edit-plan">{lang === "vi" ? "Gói dịch vụ" : "Plan Tier"}</Label>
              <Select value={planTier} onValueChange={setPlanTier}>
                <SelectTrigger id="edit-plan">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="free">Free (2 targets)</SelectItem>
                  <SelectItem value="pro">Pro (10 · MP4)</SelectItem>
                  <SelectItem value="unlimited">Unlimited (∞)</SelectItem>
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
                id="edit-override"
                type="number"
                min={0}
                max={10000}
                placeholder={lang === "vi" ? "Theo gói mặc định" : "Default by plan"}
                value={overrideStr}
                onChange={(e) => setOverrideStr(e.target.value)}
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="edit-expires">{lang === "vi" ? "Hạn gói" : "Plan Expiry"}</Label>
              <div className="flex items-center gap-1.5">
                <Input
                  id="edit-expires"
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
            <Label htmlFor="edit-telegram">Telegram Chat ID</Label>
            <Input
              id="edit-telegram"
              placeholder="12345678"
              value={telegramChatId}
              onChange={(e) => setTelegramChatId(e.target.value)}
            />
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
              {loading && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              {lang === "vi" ? "Lưu thay đổi" : "Save Changes"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
