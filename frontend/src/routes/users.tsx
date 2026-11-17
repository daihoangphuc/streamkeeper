import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import {
  Users as UsersIcon,
  UserPlus,
  RefreshCw,
  Search,
  Clock,
  CheckCircle2,
  Trash2,
  Edit2,
  Radio,
  Send,
  Calendar,
  AlertTriangle,
  Loader2,
  Info,
} from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { format } from "date-fns";

import { useLang } from "@/lib/i18n";
import { describeApiError } from "@/lib/api-client";
import { usersRepository } from "@/lib/repositories";
import type { UserAdminItem, UserCreateIn, UserUpdateIn } from "@/lib/repositories/users";
import { Topbar } from "@/components/app-shell";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { AdminGuard } from "@/components/admin-guard";
import { useCurrentUser } from "@/lib/use-current-user";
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

export const Route = createFileRoute("/users")({
  head: () => ({
    meta: [
      { title: "Quản lý người dùng — StreamKeeper" },
      { name: "description", content: "Quản lý người dùng và phân quyền hệ thống." },
    ],
  }),
  component: () => (
    <AdminGuard>
      <UsersRoute />
    </AdminGuard>
  ),
});

const ROLE_CONFIG: Record<string, { label: string; color: string }> = {
  owner: {
    label: "Owner",
    color: "bg-purple-500/15 text-purple-600 dark:text-purple-400 border-purple-500/30",
  },
  admin: {
    label: "Admin",
    color: "bg-blue-500/15 text-blue-600 dark:text-blue-400 border-blue-500/30",
  },
  member: {
    label: "Member",
    color: "bg-slate-500/15 text-slate-600 dark:text-slate-400 border-slate-500/30",
  },
  operator: {
    label: "Operator",
    color: "bg-amber-500/15 text-amber-600 dark:text-amber-400 border-amber-500/30",
  },
  viewer: {
    label: "Viewer",
    color: "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-500/30",
  },
};

function UsersRoute() {
  const lang = useLang();
  const queryClient = useQueryClient();
  const { user: currentUser } = useCurrentUser();

  const [searchQuery, setSearchQuery] = useState("");
  const [selectedRole, setSelectedRole] = useState<string>("all");
  const [page, setPage] = useState(1);
  const pageSize = 20;

  // Dialog states
  const [isAddOpen, setIsAddOpen] = useState(false);
  const [editingUser, setEditingUser] = useState<UserAdminItem | null>(null);
  const [deletingUser, setDeletingUser] = useState<UserAdminItem | null>(null);

  // Queries
  const { data, isLoading, isFetching, refetch } = useQuery({
    queryKey: ["admin-users-list", page, pageSize, searchQuery, selectedRole],
    queryFn: () =>
      usersRepository.list({
        page,
        page_size: pageSize,
        q: searchQuery.trim() ? searchQuery.trim() : undefined,
        role: selectedRole !== "all" ? selectedRole : undefined,
      }),
  });

  // Mutations
  const createMutation = useMutation({
    mutationFn: (payload: UserCreateIn) => usersRepository.create(payload),
    onSuccess: (newUser) => {
      queryClient.invalidateQueries({ queryKey: ["admin-users-list"] });
      setIsAddOpen(false);
      toast.success(
        lang === "vi"
          ? `Đã thêm người dùng ${newUser.email}! Họ có thể đăng nhập bằng Auth0 ngay bây giờ.`
          : `User ${newUser.email} added! They can now log in via Auth0.`,
      );
    },
    onError: (err) => {
      toast.error(describeApiError(err).message);
    },
  });

  const updateMutation = useMutation({
    mutationFn: ({ id, payload }: { id: string; payload: UserUpdateIn }) =>
      usersRepository.update(id, payload),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["admin-users-list"] });
      setEditingUser(null);
      toast.success(
        lang === "vi" ? "Đã cập nhật thông tin người dùng!" : "User updated successfully!",
      );
    },
    onError: (err) => {
      toast.error(describeApiError(err).message);
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => usersRepository.delete(id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["admin-users-list"] });
      setDeletingUser(null);
      toast.success(lang === "vi" ? "Đã xóa người dùng thành công!" : "User deleted successfully!");
    },
    onError: (err) => {
      toast.error(describeApiError(err).message);
    },
  });

  const users = data?.items ?? [];
  const total = data?.total ?? 0;
  const totalPages = Math.ceil(total / pageSize) || 1;

  return (
    <>
      <Topbar
        title={lang === "vi" ? "Quản lý người dùng" : "User Management"}
        subtitle={
          isLoading
            ? lang === "vi"
              ? "Đang tải dữ liệu..."
              : "Loading..."
            : `${total} ${lang === "vi" ? "người dùng" : "users"} · ${lang === "vi" ? `Trang ${page}/${totalPages}` : `Page ${page}/${totalPages}`}`
        }
        actions={
          // Mobile: icon-only + aria-label để topbar không xuống dòng.
          <div className="flex items-center gap-1.5 sm:gap-2">
            <Button
              size="sm"
              variant="outline"
              onClick={() => refetch()}
              disabled={isFetching}
              aria-label={lang === "vi" ? "Làm mới" : "Refresh"}
              title={lang === "vi" ? "Làm mới" : "Refresh"}
              className="touch-44"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${isFetching ? "animate-spin" : ""}`} />
              <span className="hidden sm:inline">{lang === "vi" ? "Làm mới" : "Refresh"}</span>
            </Button>
            <Button
              size="sm"
              onClick={() => setIsAddOpen(true)}
              aria-label={lang === "vi" ? "Thêm người dùng" : "Add User"}
              title={lang === "vi" ? "Thêm người dùng" : "Add User"}
              className="touch-44"
            >
              <UserPlus className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">
                {lang === "vi" ? "Thêm người dùng" : "Add User"}
              </span>
            </Button>
          </div>
        }
      />

      <div className="page-container">
        {/* Filter / Search bar */}
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex flex-1 items-center gap-2">
            <div className="relative flex-1 max-w-sm">
              <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                placeholder={
                  lang === "vi" ? "Tìm theo email hoặc tên..." : "Search by email or name..."
                }
                value={searchQuery}
                onChange={(e) => {
                  setSearchQuery(e.target.value);
                  setPage(1);
                }}
                className="pl-9"
              />
            </div>
            <Select
              value={selectedRole}
              onValueChange={(val) => {
                setSelectedRole(val);
                setPage(1);
              }}
            >
              <SelectTrigger className="w-[150px]">
                <SelectValue placeholder={lang === "vi" ? "Lọc vai trò" : "Filter role"} />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">
                  {lang === "vi" ? "Tất cả vai trò" : "All Roles"}
                </SelectItem>
                <SelectItem value="owner">Owner</SelectItem>
                <SelectItem value="admin">Admin</SelectItem>
                <SelectItem value="member">Member</SelectItem>
                <SelectItem value="operator">Operator</SelectItem>
                <SelectItem value="viewer">Viewer</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>

        {/* Users Table */}
        <div className="panel overflow-hidden border border-border rounded-lg bg-card shadow-sm">
          {isLoading ? (
            <div className="space-y-3 p-6">
              {Array.from({ length: 5 }).map((_, i) => (
                <div key={i} className="h-12 animate-pulse rounded bg-muted/40" />
              ))}
            </div>
          ) : users.length === 0 ? (
            <div className="py-16 text-center text-sm text-muted-foreground">
              <UsersIcon className="mx-auto mb-3 h-10 w-10 opacity-30" />
              {lang === "vi"
                ? "Không tìm thấy người dùng nào phù hợp."
                : "No users found matching criteria."}
            </div>
          ) : (
            <div className="scroll-x">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-border bg-muted/30 text-xs font-semibold uppercase text-muted-foreground">
                    <th className="px-4 py-3">{lang === "vi" ? "Người dùng" : "User"}</th>
                    <th className="px-4 py-3">{lang === "vi" ? "Vai trò" : "Role"}</th>
                    <th className="px-4 py-3">
                      {lang === "vi" ? "Trạng thái Auth0" : "Auth0 Status"}
                    </th>
                    <th className="px-4 py-3">
                      {lang === "vi" ? "Targets & Bản ghi" : "Targets & Recs"}
                    </th>
                    <th className="px-4 py-3">Telegram ID</th>
                    <th className="px-4 py-3">{lang === "vi" ? "Ngày tạo" : "Joined"}</th>
                    <th className="px-4 py-3 text-right">
                      {lang === "vi" ? "Thao tác" : "Actions"}
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {users.map((u) => {
                    const isSelf = Boolean(
                      currentUser?.id === u.id ||
                      (currentUser?.email &&
                        currentUser.email.toLowerCase() === u.email.toLowerCase()),
                    );
                    const roleBadge = ROLE_CONFIG[u.role] || {
                      label: u.role,
                      color: "bg-muted text-foreground",
                    };
                    const initials = (u.name || u.email).substring(0, 2).toUpperCase();

                    return (
                      <tr key={u.id} className="hover:bg-muted/30 transition-colors">
                        <td className="px-4 py-3">
                          <div className="flex items-center gap-3">
                            {u.picture ? (
                              <img
                                src={u.picture}
                                alt={u.name || u.email}
                                className="h-9 w-9 rounded-full object-cover border border-border"
                              />
                            ) : (
                              <div className="flex h-9 w-9 items-center justify-center rounded-full bg-primary/10 font-medium text-xs text-primary border border-primary/20">
                                {initials}
                              </div>
                            )}
                            <div>
                              <div className="flex items-center gap-2">
                                <span className="font-medium text-foreground">
                                  {u.name || u.email.split("@")[0]}
                                </span>
                                {isSelf && (
                                  <Badge
                                    variant="outline"
                                    className="text-[10px] px-1.5 py-0 bg-primary/10 text-primary border-primary/30"
                                  >
                                    {lang === "vi" ? "Bạn" : "You"}
                                  </Badge>
                                )}
                              </div>
                              <span className="text-xs text-muted-foreground block truncate max-w-[220px]">
                                {u.email}
                              </span>
                            </div>
                          </div>
                        </td>

                        <td className="px-4 py-3">
                          <Badge
                            variant="outline"
                            className={`font-mono text-xs border ${roleBadge.color}`}
                          >
                            {roleBadge.label}
                          </Badge>
                        </td>

                        <td className="px-4 py-3">
                          {u.is_linked_auth0 || u.auth_subject ? (
                            <Badge
                              variant="outline"
                              className="text-[11px] font-normal border-emerald-500/40 text-emerald-600 dark:text-emerald-400 bg-emerald-500/10 inline-flex items-center gap-1"
                            >
                              <CheckCircle2 className="h-3 w-3" />
                              {lang === "vi" ? "Đã liên kết" : "Connected"}
                            </Badge>
                          ) : (
                            <Badge
                              variant="outline"
                              className="text-[11px] font-normal border-amber-500/40 text-amber-600 dark:text-amber-400 bg-amber-500/10 inline-flex items-center gap-1"
                            >
                              <Clock className="h-3 w-3" />
                              {lang === "vi" ? "Chờ đăng nhập" : "Pending login"}
                            </Badge>
                          )}
                        </td>

                        <td className="px-4 py-3">
                          <div className="text-xs space-y-0.5">
                            <span className="inline-flex items-center gap-1 font-medium text-foreground">
                              <Radio className="h-3 w-3 text-muted-foreground" />
                              {u.targets_count} targets
                            </span>
                            <span className="text-muted-foreground block text-[11px]">
                              {u.recordings_count} {lang === "vi" ? "bản ghi" : "recordings"}
                            </span>
                          </div>
                        </td>

                        <td className="px-4 py-3 font-mono text-xs text-muted-foreground">
                          {u.telegram_chat_id ? (
                            <span className="inline-flex items-center gap-1 bg-muted px-2 py-0.5 rounded text-[11px]">
                              <Send className="h-3 w-3 text-blue-500" />
                              {u.telegram_chat_id}
                            </span>
                          ) : (
                            <span className="text-muted-foreground/60">—</span>
                          )}
                        </td>

                        <td className="px-4 py-3 text-xs text-muted-foreground">
                          <span className="inline-flex items-center gap-1">
                            <Calendar className="h-3 w-3" />
                            {u.created_at ? format(new Date(u.created_at), "dd/MM/yyyy") : "—"}
                          </span>
                        </td>

                        <td className="px-4 py-3 text-right">
                          <div className="flex items-center justify-end gap-1.5">
                            <Button
                              size="sm"
                              variant="ghost"
                              className="h-8 px-2.5"
                              onClick={() => setEditingUser(u)}
                            >
                              <Edit2 className="h-3.5 w-3.5 text-muted-foreground" />
                              <span className="sr-only">Edit</span>
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              className="h-8 px-2.5 text-destructive hover:text-destructive hover:bg-destructive/10"
                              disabled={isSelf}
                              title={
                                isSelf
                                  ? lang === "vi"
                                    ? "Không thể tự xóa tài khoản của bạn"
                                    : "Cannot delete your own account"
                                  : undefined
                              }
                              onClick={() => setDeletingUser(u)}
                            >
                              <Trash2 className="h-3.5 w-3.5" />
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
          )}

          {/* Pagination */}
          {totalPages > 1 && (
            <div className="flex items-center justify-between border-t border-border px-4 py-3 text-xs text-muted-foreground">
              <span>
                {lang === "vi"
                  ? `Hiển thị ${(page - 1) * pageSize + 1}–${Math.min(page * pageSize, total)} trong số ${total} người dùng`
                  : `Showing ${(page - 1) * pageSize + 1}–${Math.min(page * pageSize, total)} of ${total} users`}
              </span>
              <div className="flex items-center gap-1.5">
                <Button
                  size="sm"
                  variant="outline"
                  className="h-7 px-2.5 text-xs"
                  disabled={page <= 1}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                >
                  {lang === "vi" ? "Trước" : "Prev"}
                </Button>
                <span className="font-medium px-2">
                  {page} / {totalPages}
                </span>
                <Button
                  size="sm"
                  variant="outline"
                  className="h-7 px-2.5 text-xs"
                  disabled={page >= totalPages}
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                >
                  {lang === "vi" ? "Sau" : "Next"}
                </Button>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Dialog Thêm người dùng */}
      <CreateUserDialog
        open={isAddOpen}
        onOpenChange={setIsAddOpen}
        lang={lang}
        loading={createMutation.isPending}
        onSubmit={(payload) => createMutation.mutate(payload)}
      />

      {/* Dialog Sửa người dùng */}
      {editingUser && (
        <EditUserDialog
          user={editingUser}
          open={!!editingUser}
          onOpenChange={(open) => !open && setEditingUser(null)}
          lang={lang}
          isSelf={Boolean(
            currentUser?.id === editingUser.id ||
            (currentUser?.email &&
              currentUser.email.toLowerCase() === editingUser.email.toLowerCase()),
          )}
          loading={updateMutation.isPending}
          onSubmit={(payload) => updateMutation.mutate({ id: editingUser.id, payload })}
        />
      )}

      {/* Dialog Xác nhận xóa */}
      {deletingUser && (
        <ConfirmDialog
          open={!!deletingUser}
          onOpenChange={(open) => !open && setDeletingUser(null)}
          title={lang === "vi" ? "Xác nhận xóa người dùng" : "Confirm Delete User"}
          description={
            <div className="space-y-2">
              <p>
                {lang === "vi"
                  ? `Bạn có chắc chắn muốn xóa tài khoản ${deletingUser.email}?`
                  : `Are you sure you want to delete the user account ${deletingUser.email}?`}
              </p>
              <div className="rounded bg-destructive/10 p-2.5 text-xs text-destructive flex items-start gap-2">
                <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                <span>
                  {lang === "vi"
                    ? "Hành động này không thể hoàn tác. Mọi cấu hình theo dõi target của người dùng này sẽ bị hủy bỏ."
                    : "This action cannot be undone. All target tracking subscriptions belonging to this user will be removed."}
                </span>
              </div>
            </div>
          }
          destructive
          loading={deleteMutation.isPending}
          confirmLabel={lang === "vi" ? "Xóa người dùng" : "Delete User"}
          cancelLabel={lang === "vi" ? "Hủy" : "Cancel"}
          onConfirm={() => deleteMutation.mutate(deletingUser.id)}
        />
      )}
    </>
  );
}

function CreateUserDialog({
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
    onSubmit({
      email: email.trim(),
      name: name.trim() ? name.trim() : null,
      role,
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
              <Select value={role} onValueChange={setRole}>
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
              <Label htmlFor="create-telegram">Telegram Chat ID</Label>
              <Input
                id="create-telegram"
                placeholder="12345678"
                value={telegramChatId}
                onChange={(e) => setTelegramChatId(e.target.value)}
              />
            </div>
          </div>

          <div className="rounded-md border border-blue-500/20 bg-blue-500/5 p-3 flex items-start gap-2.5 text-xs text-muted-foreground">
            <Info className="h-4 w-4 text-blue-500 shrink-0 mt-0.5" />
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

function EditUserDialog({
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
  const [telegramChatId, setTelegramChatId] = useState(user.telegram_chat_id || "");

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    onSubmit({
      name: name.trim() ? name.trim() : null,
      role,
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
              <Label htmlFor="edit-telegram">Telegram Chat ID</Label>
              <Input
                id="edit-telegram"
                placeholder="12345678"
                value={telegramChatId}
                onChange={(e) => setTelegramChatId(e.target.value)}
              />
            </div>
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
