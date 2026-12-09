import { useState } from "react";
import { Link } from "@tanstack/react-router";
import {
  Ban,
  Calendar,
  CheckCircle2,
  Clock,
  Database,
  Edit2,
  Eye,
  GitMerge,
  KeyRound,
  Radio,
  Trash2,
  Users as UsersIcon,
} from "lucide-react";

const DATE_FMT = new Intl.DateTimeFormat("en-GB", {
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
});

function fmtShortDate(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return DATE_FMT.format(d);
}

import { LoadError } from "@/components/load-error";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type { Lang } from "@/lib/i18n";
import type { UserAdminItem } from "@/lib/repositories/users";

function RoleBadge({ u, lang }: { u: UserAdminItem; lang: Lang }) {
  const isAdminRole =
    u.is_admin || u.role === "owner" || u.role === "admin" || Boolean(u.is_env_admin);
  const label = isAdminRole ? "Admin" : u.role === "viewer" ? "Viewer" : "User";
  const color = isAdminRole
    ? "bg-primary/15 text-primary border-primary/30"
    : "bg-muted text-muted-foreground border-border";

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <Badge variant="outline" className={`border font-mono text-xs ${color}`}>
        {label}
      </Badge>
      {u.is_env_admin ? (
        <Badge
          variant="outline"
          title={
            lang === "vi"
              ? "Cấu hình qua biến môi trường ADMIN_EMAILS"
              : "Configured via ADMIN_EMAILS environment variable"
          }
          className="border-signal/35 bg-signal/10 px-1.5 py-0 font-mono text-[10px] font-normal text-signal"
        >
          ADMIN_EMAILS
        </Badge>
      ) : null}
    </div>
  );
}

const PLAN_CONFIG: Record<string, { label: string; color: string }> = {
  unlimited: {
    label: "Unlimited",
    color: "bg-primary/15 text-primary border-primary/30",
  },
  studio: {
    label: "Studio",
    color: "bg-warn/15 text-warn border-warn/30",
  },
  pro: {
    label: "Pro",
    color: "bg-signal/15 text-signal border-signal/30",
  },
  free: {
    label: "Trial",
    color: "bg-muted text-muted-foreground border-border",
  },
  expired: {
    label: "Expired",
    color: "bg-destructive/10 text-destructive border-destructive/35",
  },
};

function PlanBadge({ u, lang }: { u: UserAdminItem; lang: Lang }) {
  const cfg = PLAN_CONFIG[u.plan_tier] || PLAN_CONFIG.free;
  const label =
    u.plan_tier === "expired"
      ? lang === "vi"
        ? "Hết hạn"
        : "Expired"
      : u.plan_tier === "free" &&
          typeof u.trial_days_remaining === "number" &&
          u.trial_days_remaining > 0
        ? lang === "vi"
          ? `Dùng thử (${u.trial_days_remaining} ngày)`
          : `Trial (${u.trial_days_remaining}d)`
        : cfg.label;
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <Badge variant="outline" className={`border font-mono text-xs ${cfg.color}`}>
        {label}
      </Badge>
      {u.is_plan_expired && u.plan_tier !== "expired" ? (
        <Badge
          variant="outline"
          className="border-warn/40 bg-warn/10 text-[10px] font-normal text-warn"
        >
          {lang === "vi" ? "Hết hạn" : "Expired"}
        </Badge>
      ) : null}
      {u.is_suspended ? (
        <Badge
          variant="outline"
          title={u.suspended_reason || undefined}
          className="border-destructive/40 bg-destructive/10 text-[10px] font-normal text-destructive"
        >
          {lang === "vi" ? "Đã khóa" : "Suspended"}
        </Badge>
      ) : null}
      {(u.risk_flags ?? [])
        .filter((flag) => flag !== "suspended")
        .map((flag) => (
          <Badge
            key={flag}
            variant="outline"
            className="border-warn/40 bg-warn/10 text-[10px] font-normal text-warn"
          >
            {flag === "multiple_refunds"
              ? lang === "vi"
                ? "Nhiều hoàn tiền"
                : "Multi-refund"
              : lang === "vi"
                ? "Spam đơn"
                : "Checkout spam"}
          </Badge>
        ))}
    </div>
  );
}

function UserAvatar({ u }: { u: UserAdminItem }) {
  const [broken, setBroken] = useState(false);
  const initials = (u.name || u.email).substring(0, 2).toUpperCase();
  if (u.picture && !broken) {
    return (
      <img
        src={u.picture}
        alt={u.name || u.email}
        width={36}
        height={36}
        loading="lazy"
        decoding="async"
        referrerPolicy="no-referrer"
        onError={() => setBroken(true)}
        className="h-9 w-9 shrink-0 rounded-full border border-border object-cover"
      />
    );
  }
  return (
    <div
      aria-hidden="true"
      className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-primary/20 bg-primary/10 text-xs font-medium text-primary"
    >
      {initials}
    </div>
  );
}

function AuthStatusBadge({ u, lang }: { u: UserAdminItem; lang: Lang }) {
  const provider =
    u.auth_provider ??
    ((u.auth_subject ?? "").startsWith("google|")
      ? "google"
      : u.is_linked_oidc || u.auth_subject
        ? "oidc"
        : u.has_api_key
          ? "api_key"
          : "pending");

  if (provider === "google") {
    return (
      <Badge
        variant="outline"
        className="inline-flex items-center gap-1 border-success/40 bg-success/10 text-[11px] font-normal text-success"
      >
        <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
        Google
      </Badge>
    );
  }
  if (provider === "oidc") {
    return (
      <Badge
        variant="outline"
        className="inline-flex items-center gap-1 border-success/40 bg-success/10 text-[11px] font-normal text-success"
      >
        <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
        {lang === "vi" ? "Đã liên kết" : "Connected"}
      </Badge>
    );
  }
  if (provider === "api_key") {
    return (
      <Badge
        variant="outline"
        className="inline-flex items-center gap-1 border-signal/40 bg-signal/10 text-[11px] font-normal text-signal"
      >
        <KeyRound className="h-3 w-3" aria-hidden="true" />
        API Key
      </Badge>
    );
  }
  return (
    <Badge
      variant="outline"
      className="inline-flex items-center gap-1 border-warn/40 bg-warn/10 text-[11px] font-normal text-warn"
    >
      <Clock className="h-3 w-3" aria-hidden="true" />
      {lang === "vi" ? "Chờ đăng nhập" : "Pending login"}
    </Badge>
  );
}

export function UsersList({
  users,
  total,
  page,
  pageSize,
  totalPages,
  isLoading,
  error,
  lang,
  currentUserEmail,
  currentUserId,
  canManageOwners = false,
  onRetry,
  onPageChange,
  onEdit,
  onRevokePlan,
  onMerge,
  onDelete,
}: {
  users: UserAdminItem[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  isLoading: boolean;
  error: unknown;
  lang: Lang;
  currentUserId?: string;
  currentUserEmail?: string;
  canManageOwners?: boolean;
  onRetry: () => void;
  onPageChange: (nextPage: number) => void;
  onEdit: (user: UserAdminItem) => void;
  onRevokePlan?: (user: UserAdminItem) => void;
  onMerge: (user: UserAdminItem) => void;
  onDelete: (user: UserAdminItem) => void;
}) {
  const isSelfUser = (u: UserAdminItem) =>
    Boolean(
      currentUserId === u.id ||
      (currentUserEmail && currentUserEmail.toLowerCase() === u.email.toLowerCase()),
    );

  const getPermissions = (u: UserAdminItem) => {
    const isSelf = isSelfUser(u);
    const isProtectedTarget = Boolean((u.role === "owner" || u.is_env_admin) && !canManageOwners);
    const canEdit = isSelf || !isProtectedTarget;
    const canInspect = isSelf || !isProtectedTarget;
    const canDelete = !isSelf && !u.is_env_admin && !isProtectedTarget;

    const editTitle = !canEdit
      ? lang === "vi"
        ? "Chỉ quản trị viên chính mới có quyền chỉnh sửa tài khoản này"
        : "Only primary administrators can edit this account"
      : undefined;

    const deleteTitle = isSelf
      ? lang === "vi"
        ? "Không thể tự xóa tài khoản của bạn"
        : "Cannot delete your own account"
      : u.is_env_admin
        ? lang === "vi"
          ? "Không thể xóa tài khoản được cấu hình trong ADMIN_EMAILS"
          : "Cannot delete an account listed in ADMIN_EMAILS"
        : isProtectedTarget
          ? lang === "vi"
            ? "Chỉ quản trị viên chính mới có quyền xóa tài khoản này"
            : "Only primary administrators can delete this account"
          : undefined;

    const mergeTitle = !canDelete
      ? deleteTitle
      : lang === "vi"
        ? `Gộp dữ liệu và xóa ${u.email}`
        : `Merge data and delete ${u.email}`;

    return { isSelf, canEdit, canInspect, canDelete, editTitle, mergeTitle, deleteTitle };
  };

  return (
    <div className="panel overflow-hidden">
      {isLoading ? (
        <>
          <div className="divide-y divide-border md:hidden" aria-busy="true">
            {Array.from({ length: 2 }).map((_, i) => (
              <div key={i} className="space-y-3 p-4">
                <div className="flex items-center gap-3">
                  <div className="sk-shimmer h-9 w-9 shrink-0 rounded-full bg-muted/40" />
                  <div className="flex-1 space-y-1.5">
                    <div className="sk-shimmer h-4 w-32 rounded bg-muted/40" />
                    <div className="sk-shimmer h-3 w-44 rounded bg-muted/40" />
                  </div>
                </div>
                <div className="flex gap-2">
                  <div className="sk-shimmer h-5 w-16 rounded bg-muted/40" />
                  <div className="sk-shimmer h-5 w-20 rounded bg-muted/40" />
                  <div className="sk-shimmer h-5 w-16 rounded bg-muted/40" />
                </div>
                <div className="sk-shimmer h-14 w-full rounded-md bg-muted/40" />
              </div>
            ))}
          </div>
          <div className="hidden space-y-3 p-6 md:block" aria-busy="true">
            {Array.from({ length: 4 }).map((_, i) => (
              <div key={i} className="sk-shimmer h-12 rounded bg-muted/40" />
            ))}
          </div>
        </>
      ) : error ? (
        <LoadError error={error} onRetry={onRetry} />
      ) : users.length === 0 ? (
        <div className="py-16 text-center text-sm text-muted-foreground">
          <UsersIcon className="mx-auto mb-3 h-10 w-10 opacity-30" aria-hidden="true" />
          {lang === "vi"
            ? "Không tìm thấy người dùng nào phù hợp."
            : "No users found matching criteria."}
        </div>
      ) : (
        <div className="sk-fade-in">
          {/* Mobile card view */}
          <div className="divide-y divide-border md:hidden">
            {users.map((u) => {
              const {
                isSelf,
                canEdit,
                canInspect,
                canDelete,
                editTitle,
                mergeTitle,
                deleteTitle,
              } = getPermissions(u);

              return (
                <div key={u.id} className="space-y-3 p-4">
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-3">
                      <UserAvatar u={u} />
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="truncate font-medium text-foreground">
                            {u.name || u.email.split("@")[0]}
                          </span>
                          {isSelf ? (
                            <Badge
                              variant="outline"
                              className="border-primary/30 bg-primary/10 px-1.5 py-0 text-[10px] text-primary"
                            >
                              {lang === "vi" ? "Bạn" : "You"}
                            </Badge>
                          ) : null}
                        </div>
                        <span className="block truncate text-xs text-muted-foreground">
                          {u.email}
                        </span>
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      {canInspect ? (
                        <Button
                          asChild
                          size="iconSm"
                          variant="ghost"
                          className="text-primary hover:bg-primary/10 hover:text-primary"
                        >
                          <Link
                            to="/users/$id"
                            params={{ id: u.id }}
                            title={
                              lang === "vi"
                                ? `Xem kênh & bản ghi của ${u.email} (Chỉ đọc)`
                                : `Inspect channels & recordings of ${u.email} (Read-only)`
                            }
                            aria-label={
                              lang === "vi"
                                ? `Xem không gian của ${u.email}`
                                : `Inspect workspace of ${u.email}`
                            }
                          >
                            <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                          </Link>
                        </Button>
                      ) : null}
                      <Button
                        type="button"
                        size="iconSm"
                        variant="ghost"
                        disabled={!canEdit}
                        title={editTitle}
                        onClick={() => onEdit(u)}
                        aria-label={lang === "vi" ? `Chỉnh sửa ${u.email}` : `Edit ${u.email}`}
                      >
                        <Edit2 className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
                      </Button>
                      {onRevokePlan && !u.is_admin && !u.is_env_admin && !isSelf ? (
                        <Button
                          type="button"
                          size="iconSm"
                          variant="ghost"
                          className="text-warn hover:bg-warn/10 hover:text-warn"
                          title={
                            lang === "vi"
                              ? `Thu hồi gói / Hoàn tiền / Khóa ${u.email}`
                              : `Revoke plan / Refund / Suspend ${u.email}`
                          }
                          aria-label={
                            lang === "vi"
                              ? `Thu hồi gói và hoàn tiền ${u.email}`
                              : `Revoke and refund ${u.email}`
                          }
                          onClick={() => onRevokePlan(u)}
                        >
                          <Ban className="h-3.5 w-3.5" aria-hidden="true" />
                        </Button>
                      ) : null}
                      <Button
                        type="button"
                        size="iconSm"
                        variant="ghost"
                        className="text-signal hover:bg-signal/10 hover:text-signal"
                        disabled={!canDelete}
                        aria-label={
                          lang === "vi"
                            ? `Gộp dữ liệu và xóa ${u.email}`
                            : `Merge data and delete ${u.email}`
                        }
                        title={mergeTitle}
                        onClick={() => onMerge(u)}
                      >
                        <GitMerge className="h-3.5 w-3.5" aria-hidden="true" />
                      </Button>
                      <Button
                        type="button"
                        size="iconSm"
                        variant="ghost"
                        className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                        disabled={!canDelete}
                        aria-label={lang === "vi" ? `Xóa ${u.email}` : `Delete ${u.email}`}
                        title={deleteTitle}
                        onClick={() => onDelete(u)}
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                      </Button>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <RoleBadge u={u} lang={lang} />
                    <PlanBadge u={u} lang={lang} />
                    <AuthStatusBadge u={u} lang={lang} />
                  </div>

                  <div className="grid grid-cols-2 gap-2 rounded-md border border-border/60 bg-surface-2/40 p-2.5 text-xs tabular-nums">
                    <div>
                      <div className="data-label">
                        {lang === "vi" ? "Targets & Bản ghi" : "Targets & Recs"}
                      </div>
                      <div className="mt-0.5 font-medium text-foreground">
                        {canInspect ? (
                          <Link
                            to="/users/$id"
                            params={{ id: u.id }}
                            className="hover:text-primary hover:underline"
                          >
                            {u.targets_count} /{" "}
                            {u.is_unlimited || (u.plan_tier === "unlimited" && !u.is_plan_expired)
                              ? "∞"
                              : u.max_targets}{" "}
                            targets · {u.recordings_count} {lang === "vi" ? "bản ghi" : "recs"}
                          </Link>
                        ) : (
                          <>
                            {u.targets_count} /{" "}
                            {u.is_unlimited || (u.plan_tier === "unlimited" && !u.is_plan_expired)
                              ? "∞"
                              : u.max_targets}{" "}
                            targets · {u.recordings_count} {lang === "vi" ? "bản ghi" : "recs"}
                          </>
                        )}
                      </div>
                    </div>
                    <div>
                      <div className="data-label">
                        {lang === "vi" ? "Lưu trữ / Tạo" : "Storage / Joined"}
                      </div>
                      <div className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">
                        {u.storage_channel_id || fmtShortDate(u.created_at)}
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Desktop table view */}
          <div className="scroll-x hidden md:block">
            <table className="w-full text-left text-sm">
              <caption className="sr-only">
                {lang === "vi" ? "Danh sách người dùng hệ thống" : "System users list"}
              </caption>
              <thead>
                <tr className="border-b border-border bg-muted/30 data-label">
                  <th scope="col" className="px-4 py-3">
                    {lang === "vi" ? "Người dùng" : "User"}
                  </th>
                  <th scope="col" className="px-4 py-3">
                    {lang === "vi" ? "Vai trò" : "Role"}
                  </th>
                  <th scope="col" className="px-4 py-3">
                    {lang === "vi" ? "Gói / Hạn" : "Plan"}
                  </th>
                  <th scope="col" className="px-4 py-3">
                    {lang === "vi" ? "Đăng nhập" : "Sign-in"}
                  </th>
                  <th scope="col" className="px-4 py-3">
                    {lang === "vi" ? "Targets & Bản ghi" : "Targets & Recs"}
                  </th>
                  <th scope="col" className="px-4 py-3">
                    {lang === "vi" ? "Kênh lưu trữ" : "Storage ID"}
                  </th>
                  <th scope="col" className="px-4 py-3">
                    {lang === "vi" ? "Ngày tạo" : "Joined"}
                  </th>
                  <th scope="col" className="px-4 py-3 text-right">
                    {lang === "vi" ? "Thao tác" : "Actions"}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border tabular-nums">
                {users.map((u) => {
                  const {
                    isSelf,
                    canEdit,
                    canInspect,
                    canDelete,
                    editTitle,
                    mergeTitle,
                    deleteTitle,
                  } = getPermissions(u);

                  return (
                    <tr key={u.id} className="transition-colors hover:bg-muted/30">
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-3">
                          <UserAvatar u={u} />
                          <div className="min-w-0">
                            <div className="flex items-center gap-2">
                              <span className="truncate font-medium text-foreground">
                                {u.name || u.email.split("@")[0]}
                              </span>
                              {isSelf ? (
                                <Badge
                                  variant="outline"
                                  className="border-primary/30 bg-primary/10 px-1.5 py-0 text-[10px] text-primary"
                                >
                                  {lang === "vi" ? "Bạn" : "You"}
                                </Badge>
                              ) : null}
                            </div>
                            <span className="block max-w-[220px] truncate text-xs text-muted-foreground">
                              {u.email}
                            </span>
                          </div>
                        </div>
                      </td>

                      <td className="px-4 py-3">
                        <RoleBadge u={u} lang={lang} />
                      </td>

                      <td className="px-4 py-3">
                        <div className="space-y-0.5">
                          <PlanBadge u={u} lang={lang} />
                          {u.plan_expires_at ? (
                            <span className="block font-mono text-[10px] text-muted-foreground">
                              {lang === "vi" ? "HSD: " : "Exp: "}
                              {fmtShortDate(u.plan_expires_at)}
                            </span>
                          ) : null}
                        </div>
                      </td>

                      <td className="px-4 py-3">
                        <AuthStatusBadge u={u} lang={lang} />
                      </td>

                      <td className="px-4 py-3">
                        {canInspect ? (
                          <Link
                            to="/users/$id"
                            params={{ id: u.id }}
                            className="group inline-block space-y-0.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            title={
                              lang === "vi"
                                ? `Xem kênh & bản ghi của ${u.email} (Chỉ đọc)`
                                : `Inspect channels & recordings of ${u.email} (Read-only)`
                            }
                          >
                            <span className="inline-flex items-center gap-1 font-medium text-foreground group-hover:text-primary">
                              <Radio className="h-3 w-3 text-muted-foreground group-hover:text-primary" aria-hidden="true" />
                              {u.targets_count} /{" "}
                              {u.is_unlimited || (u.plan_tier === "unlimited" && !u.is_plan_expired)
                                ? "∞"
                                : u.max_targets}{" "}
                              targets
                            </span>
                            <span className="block text-[11px] text-muted-foreground group-hover:text-foreground">
                              {u.recordings_count} {lang === "vi" ? "bản ghi" : "recordings"}
                            </span>
                          </Link>
                        ) : (
                          <div className="space-y-0.5 text-xs">
                            <span className="inline-flex items-center gap-1 font-medium text-foreground">
                              <Radio className="h-3 w-3 text-muted-foreground" aria-hidden="true" />
                              {u.targets_count} /{" "}
                              {u.is_unlimited || (u.plan_tier === "unlimited" && !u.is_plan_expired)
                                ? "∞"
                                : u.max_targets}{" "}
                              targets
                            </span>
                            <span className="block text-[11px] text-muted-foreground">
                              {u.recordings_count} {lang === "vi" ? "bản ghi" : "recordings"}
                            </span>
                          </div>
                        )}
                      </td>

                      <td className="px-4 py-3 font-mono text-xs text-muted-foreground">
                        {u.storage_channel_id ? (
                          <span className="inline-flex items-center gap-1 rounded bg-muted px-2 py-0.5 text-[11px]">
                            <Database className="h-3 w-3 text-signal" aria-hidden="true" />
                            {u.storage_channel_id}
                          </span>
                        ) : (
                          <span className="text-muted-foreground/60">—</span>
                        )}
                      </td>

                      <td className="px-4 py-3 text-xs text-muted-foreground">
                        <span className="inline-flex items-center gap-1">
                          <Calendar className="h-3 w-3" aria-hidden="true" />
                          {fmtShortDate(u.created_at)}
                        </span>
                      </td>

                      <td className="px-4 py-3 text-right">
                        <div className="flex items-center justify-end gap-1.5">
                          {canInspect ? (
                            <Button
                              asChild
                              size="sm"
                              variant="ghost"
                              className="h-8 px-2.5 text-primary hover:bg-primary/10 hover:text-primary"
                            >
                              <Link
                                to="/users/$id"
                                params={{ id: u.id }}
                                title={
                                  lang === "vi"
                                    ? `Xem kênh & bản ghi của ${u.email} (Chỉ đọc)`
                                    : `Inspect channels & recordings of ${u.email} (Read-only)`
                                }
                                aria-label={
                                  lang === "vi"
                                    ? `Xem không gian của ${u.email}`
                                    : `Inspect workspace of ${u.email}`
                                }
                              >
                                <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                                <span className="sr-only">Inspect</span>
                              </Link>
                            </Button>
                          ) : null}
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            className="h-8 px-2.5"
                            disabled={!canEdit}
                            title={editTitle}
                            onClick={() => onEdit(u)}
                            aria-label={lang === "vi" ? `Chỉnh sửa ${u.email}` : `Edit ${u.email}`}
                          >
                            <Edit2
                              className="h-3.5 w-3.5 text-muted-foreground"
                              aria-hidden="true"
                            />
                            <span className="sr-only">Edit</span>
                          </Button>
                          {onRevokePlan && !u.is_admin && !u.is_env_admin && !isSelf ? (
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className="h-8 px-2.5 text-warn hover:bg-warn/10 hover:text-warn"
                              title={
                                lang === "vi"
                                  ? `Thu hồi gói / Hoàn tiền / Khóa ${u.email}`
                                  : `Revoke plan / Refund / Suspend ${u.email}`
                              }
                              aria-label={
                                lang === "vi"
                                  ? `Thu hồi gói và hoàn tiền ${u.email}`
                                  : `Revoke and refund ${u.email}`
                              }
                              onClick={() => onRevokePlan(u)}
                            >
                              <Ban className="h-3.5 w-3.5" aria-hidden="true" />
                              <span className="sr-only">Revoke</span>
                            </Button>
                          ) : null}
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            className="h-8 px-2.5 text-signal hover:bg-signal/10 hover:text-signal"
                            disabled={!canDelete}
                            aria-label={
                              lang === "vi"
                                ? `Gộp dữ liệu và xóa ${u.email}`
                                : `Merge data and delete ${u.email}`
                            }
                            title={mergeTitle}
                            onClick={() => onMerge(u)}
                          >
                            <GitMerge className="h-3.5 w-3.5" aria-hidden="true" />
                            <span className="sr-only">Merge</span>
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            className="h-8 px-2.5 text-destructive hover:bg-destructive/10 hover:text-destructive"
                            disabled={!canDelete}
                            aria-label={lang === "vi" ? `Xóa ${u.email}` : `Delete ${u.email}`}
                            title={deleteTitle}
                            onClick={() => onDelete(u)}
                          >
                            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                            <span className="sr-only">Delete</span>
                          </Button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {totalPages > 1 ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-4 py-3 text-xs text-muted-foreground">
          <span className="tabular-nums">
            {lang === "vi"
              ? `Hiển thị ${(page - 1) * pageSize + 1}–${Math.min(page * pageSize, total)} trong số ${total} người dùng`
              : `Showing ${(page - 1) * pageSize + 1}–${Math.min(page * pageSize, total)} of ${total} users`}
          </span>
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={page <= 1}
              onClick={() => onPageChange(Math.max(1, page - 1))}
            >
              {lang === "vi" ? "Trước" : "Prev"}
            </Button>
            <span className="px-2 font-medium tabular-nums">
              {page} / {totalPages}
            </span>
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={page >= totalPages}
              onClick={() => onPageChange(Math.min(totalPages, page + 1))}
            >
              {lang === "vi" ? "Sau" : "Next"}
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
