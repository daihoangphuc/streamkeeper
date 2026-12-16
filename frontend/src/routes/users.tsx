import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, useRouter } from "@tanstack/react-router";
import { AlertTriangle, GitMerge, RefreshCw, Search, UserPlus } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { lazyToast as toast } from "@/lib/lazy-toast";

import { AdminGuard } from "@/components/admin-guard";
import { Topbar } from "@/components/app-shell";
import {
  AdminRefundDialog,
  type AdminRefundTarget,
} from "@/components/billing/admin-refund-dialog";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  CreateUserDialog,
  EditUserDialog,
  MergeUserDialog,
  type MergeUserCandidate,
} from "@/components/users/user-dialogs";
import { UsersList } from "@/components/users/users-list";
import { describeApiError, stripTrailingSlashes } from "@/lib/api-client";
import { useLang } from "@/lib/i18n";
import { patchUserInCache, removeUserFromCache } from "@/lib/live-cache-patch";
import { invalidateLiveQueries, qk } from "@/lib/queries";
import { revokeUserSubscription, type AdminRefundPayload } from "@/lib/repositories/billing";
import {
  usersRepository,
  type UserAdminItem,
  type UserCreateIn,
  type UserUpdateIn,
} from "@/lib/repositories/users";
import { useCurrentUser } from "@/lib/use-current-user";

type UsersSearch = {
  q?: string;
  role?: string;
  plan?: string;
  page?: number;
};

function UsersGuard() {
  return (
    <AdminGuard>
      <UsersPage />
    </AdminGuard>
  );
}

export const Route = createFileRoute("/users")({
  validateSearch: (search: Record<string, unknown>): UsersSearch => {
    const out: UsersSearch = {};
    if (typeof search.q === "string" && search.q) out.q = search.q;
    if (typeof search.role === "string" && search.role && search.role !== "all") {
      const norm = search.role.trim().toLowerCase();
      if (norm === "owner" || norm === "admin") out.role = "admin";
      else if (norm === "member" || norm === "user") out.role = "user";
    }
    if (typeof search.plan === "string" && search.plan && search.plan !== "all") {
      out.plan = search.plan;
    }
    const p = Number(search.page);
    if (Number.isInteger(p) && p > 1) out.page = p;
    return out;
  },
  head: () => ({
    meta: [{ title: "User Management — StreamKeeper" }, { name: "robots", content: "noindex" }],
  }),
  component: UsersGuard,
});

function UsersPage() {
  const lang = useLang();
  const initialSearch = Route.useSearch();
  const navigate = Route.useNavigate();
  const router = useRouter();
  const queryClient = useQueryClient();
  const { user: currentUser } = useCurrentUser();

  const [searchQuery, setSearchQuery] = useState(initialSearch.q ?? "");
  const [debouncedQuery, setDebouncedQuery] = useState((initialSearch.q ?? "").trim());
  const [selectedRole, setSelectedRole] = useState<string>(initialSearch.role ?? "all");
  const [selectedPlan, setSelectedPlan] = useState<string>(initialSearch.plan ?? "all");
  const [page, setPage] = useState(initialSearch.page ?? 1);
  const pageSize = 20;

  const [isAddOpen, setIsAddOpen] = useState(false);
  const [editingUser, setEditingUser] = useState<UserAdminItem | null>(null);
  const [revokingUser, setRevokingUser] = useState<UserAdminItem | null>(null);
  const [mergingUser, setMergingUser] = useState<UserAdminItem | null>(null);
  const [deletingUser, setDeletingUser] = useState<UserAdminItem | null>(null);
  const [manualRefreshing, setManualRefreshing] = useState(false);

  useEffect(() => {
    const trimmed = searchQuery.trim();
    const timer = window.setTimeout(() => {
      setDebouncedQuery((prev) => {
        if (prev !== trimmed) setPage(1);
        return trimmed;
      });
    }, 250);
    return () => window.clearTimeout(timer);
  }, [searchQuery]);

  useEffect(() => {
    if (stripTrailingSlashes(router.state.location.pathname) !== "/users") return;
    const nextSearch: UsersSearch = {};
    if (debouncedQuery) nextSearch.q = debouncedQuery;
    if (selectedRole !== "all") nextSearch.role = selectedRole;
    if (selectedPlan !== "all") nextSearch.plan = selectedPlan;
    if (page > 1) nextSearch.page = page;
    if (
      (initialSearch.q ?? undefined) === nextSearch.q &&
      (initialSearch.role ?? undefined) === nextSearch.role &&
      (initialSearch.plan ?? undefined) === nextSearch.plan &&
      (initialSearch.page ?? undefined) === nextSearch.page
    ) {
      return;
    }
    void navigate({ search: nextSearch, replace: true, resetScroll: false });
  }, [
    navigate,
    router,
    debouncedQuery,
    selectedRole,
    selectedPlan,
    page,
    initialSearch.q,
    initialSearch.role,
    initialSearch.plan,
    initialSearch.page,
  ]);

  const { data, error, isLoading, refetch } = useQuery({
    queryKey: qk.users({
      page,
      pageSize,
      q: debouncedQuery,
      role: selectedRole,
      plan: selectedPlan,
    }),
    queryFn: () =>
      usersRepository.list({
        page,
        page_size: pageSize,
        q: debouncedQuery || undefined,
        role: selectedRole !== "all" ? selectedRole : undefined,
        plan: selectedPlan !== "all" ? selectedPlan : undefined,
      }),
    placeholderData: keepPreviousData,
  });

  const handleManualRefresh = useCallback(() => {
    setManualRefreshing(true);
    void refetch().finally(() => setManualRefreshing(false));
  }, [refetch]);

  const handleRetry = useCallback(() => {
    void refetch();
  }, [refetch]);

  const createMutation = useMutation({
    mutationFn: (payload: UserCreateIn) => usersRepository.create(payload),
    onSuccess: (newUser) => {
      void queryClient.invalidateQueries({ queryKey: qk.users() });
      setIsAddOpen(false);
      toast.success(`User ${newUser.email} added! They can now sign in with Google.`);
    },
    onError: (err) => {
      toast.error(describeApiError(err).message);
    },
  });

  const updateMutation = useMutation({
    mutationFn: ({ id, payload }: { id: string; payload: UserUpdateIn }) =>
      usersRepository.update(id, payload),
    onSuccess: (updatedUser, variables) => {
      patchUserInCache(queryClient, updatedUser);
      if (variables.id === currentUser?.id) {
        void queryClient.invalidateQueries({ queryKey: qk.currentUser() });
      }
      setEditingUser(null);
      toast.success("User updated successfully!");
    },
    onError: (err) => {
      toast.error(describeApiError(err).message);
    },
  });

  const mergeMutation = useMutation({
    mutationFn: ({ sourceId, targetUserId }: { sourceId: string; targetUserId: string }) =>
      usersRepository.merge(sourceId, targetUserId),
    onSuccess: (res, variables) => {
      removeUserFromCache(queryClient, variables.sourceId);
      void queryClient.invalidateQueries({ queryKey: qk.users() });
      if (variables.sourceId === currentUser?.id || variables.targetUserId === currentUser?.id) {
        void queryClient.invalidateQueries({ queryKey: qk.currentUser() });
      }
      void queryClient.invalidateQueries({ queryKey: qk.targets() });
      invalidateLiveQueries(["recordings-list", "overview"]);
      void queryClient.invalidateQueries({ queryKey: qk.webhooks() });
      setMergingUser(null);
      toast.success(res.message);
    },
    onError: (err) => {
      toast.error(describeApiError(err).message);
    },
  });

  const revokeMutation = useMutation({
    mutationFn: ({ userId, payload }: { userId: string; payload: AdminRefundPayload }) =>
      revokeUserSubscription(userId, payload),
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: qk.users() });
      void queryClient.invalidateQueries({ queryKey: qk.targets() });
      void queryClient.invalidateQueries({ queryKey: qk.overviewBilling() });
      setRevokingUser(null);
      toast.success(res.message);
    },
    onError: (err) => {
      toast.error(describeApiError(err).message);
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => usersRepository.delete(id),
    onSuccess: (_res, deletedId) => {
      removeUserFromCache(queryClient, deletedId);
      void queryClient.invalidateQueries({ queryKey: qk.users() });
      void queryClient.invalidateQueries({ queryKey: qk.targets() });
      void queryClient.invalidateQueries({ queryKey: qk.overviewBilling() });
      setDeletingUser(null);
      toast.success("User deleted successfully!");
    },
    onError: (err) => {
      toast.error(describeApiError(err).message);
    },
  });

  const users = useMemo(() => data?.items ?? [], [data?.items]);
  const total = data?.total ?? 0;
  const totalPages = Math.ceil(total / pageSize) || 1;

  const mergeCandidates = useMemo<MergeUserCandidate[]>(() => {
    if (!mergingUser) return [];
    const seen = new Set<string>();
    const list: MergeUserCandidate[] = [];
    if (currentUser && currentUser.id !== mergingUser.id) {
      seen.add(currentUser.id);
      list.push({
        id: currentUser.id,
        email: currentUser.email,
        name: currentUser.name,
        isSelf: true,
      });
    }
    for (const u of users) {
      if (u.id === mergingUser.id || seen.has(u.id)) continue;
      seen.add(u.id);
      list.push({
        id: u.id,
        email: u.email,
        name: u.name,
        isSelf: Boolean(
          currentUser?.id === u.id ||
          (currentUser?.email && currentUser.email.toLowerCase() === u.email.toLowerCase()),
        ),
      });
    }
    return list;
  }, [mergingUser, currentUser, users]);

  return (
    <>
      <Topbar
        title="User Management"
        subtitle={isLoading ? "Loading…" : `${total} users · Page ${page}/${totalPages}`}
        actions={
          <div className="flex items-center gap-1.5 sm:gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={handleManualRefresh}
              disabled={manualRefreshing}
              aria-label="Refresh"
              title="Refresh"
              className="touch-44"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${manualRefreshing ? "animate-spin" : ""}`}
                aria-hidden="true"
              />
              <span className="hidden sm:inline">Refresh</span>
            </Button>
            <Button
              type="button"
              size="sm"
              onClick={() => setIsAddOpen(true)}
              aria-label="Add User"
              title="Add User"
              className="touch-44"
            >
              <UserPlus className="h-3.5 w-3.5" aria-hidden="true" />
              <span className="hidden sm:inline">Add User</span>
            </Button>
          </div>
        }
      />

      <div className="page-container">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex flex-col gap-2 sm:flex-1 sm:flex-row sm:items-center">
            <div className="relative w-full sm:max-w-sm sm:flex-1">
              <Search
                className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
                aria-hidden="true"
              />
              <Input
                type="search"
                name="q"
                autoComplete="off"
                spellCheck={false}
                placeholder="Search by email or name…"
                aria-label="Search by email or name"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="pl-9"
              />
            </div>
            <div className="grid grid-cols-2 gap-2 sm:contents">
              <Select
                value={selectedRole}
                onValueChange={(val) => {
                  setSelectedRole(val);
                  setPage(1);
                }}
              >
                <SelectTrigger aria-label="Filter role" className="w-full sm:w-[150px]">
                  <SelectValue placeholder="Filter role" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All Roles</SelectItem>
                  <SelectItem value="admin">Admin</SelectItem>
                  <SelectItem value="user">User</SelectItem>
                </SelectContent>
              </Select>
              <Select
                value={selectedPlan}
                onValueChange={(val) => {
                  setSelectedPlan(val);
                  setPage(1);
                }}
              >
                <SelectTrigger aria-label="Filter plan" className="w-full sm:w-[150px]">
                  <SelectValue placeholder="Filter plan" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All Plans</SelectItem>
                  <SelectItem value="free">Free Trial</SelectItem>
                  <SelectItem value="expired">Expired</SelectItem>
                  <SelectItem value="pro">Pro</SelectItem>
                  <SelectItem value="studio">Studio</SelectItem>
                  <SelectItem value="unlimited">Unlimited</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
        </div>

        <UsersList
          users={users}
          total={total}
          page={page}
          pageSize={pageSize}
          totalPages={totalPages}
          isLoading={isLoading}
          error={error}
          lang={lang}
          currentUserId={currentUser?.id}
          currentUserEmail={currentUser?.email}
          canManageOwners={Boolean(currentUser?.role === "owner" || currentUser?.is_env_admin)}
          onRetry={handleRetry}
          onPageChange={setPage}
          onEdit={setEditingUser}
          onRevokePlan={setRevokingUser}
          onMerge={setMergingUser}
          onDelete={setDeletingUser}
        />
      </div>

      <CreateUserDialog
        open={isAddOpen}
        onOpenChange={setIsAddOpen}
        lang={lang}
        loading={createMutation.isPending}
        onSubmit={(payload) => createMutation.mutate(payload)}
      />

      {editingUser ? (
        <EditUserDialog
          user={editingUser}
          open={Boolean(editingUser)}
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
      ) : null}

      {revokingUser ? (
        <AdminRefundDialog
          target={
            {
              userEmail: revokingUser.email,
              planTier: revokingUser.plan_tier,
              hasPaidOrder: Boolean((revokingUser.paid_orders_count ?? 0) > 0),
            } satisfies AdminRefundTarget
          }
          open={Boolean(revokingUser)}
          onOpenChange={(open) => !open && setRevokingUser(null)}
          lang={lang}
          loading={revokeMutation.isPending}
          onSubmit={(payload) => revokeMutation.mutate({ userId: revokingUser.id, payload })}
        />
      ) : null}

      {mergingUser ? (
        <MergeUserDialog
          sourceUser={mergingUser}
          candidateTargets={mergeCandidates}
          defaultTargetId={
            currentUser && currentUser.id !== mergingUser.id
              ? currentUser.id
              : (mergeCandidates[0]?.id ?? "")
          }
          open={Boolean(mergingUser)}
          onOpenChange={(open) => !open && setMergingUser(null)}
          lang={lang}
          loading={mergeMutation.isPending}
          onSubmit={(targetUserId) =>
            mergeMutation.mutate({ sourceId: mergingUser.id, targetUserId })
          }
        />
      ) : null}

      {deletingUser ? (
        <ConfirmDialog
          open={Boolean(deletingUser)}
          onOpenChange={(open) => !open && setDeletingUser(null)}
          title="Confirm Delete User"
          description={
            <div className="space-y-2">
              <p>{`Are you sure you want to delete the user account ${deletingUser.email}?`}</p>
              <div className="flex items-start gap-2 rounded-xl border border-destructive/30 bg-destructive/10 p-3 text-xs text-destructive">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                <div className="space-y-1.5">
                  {deletingUser.targets_count > 0 || deletingUser.recordings_count > 0 ? (
                    <p className="font-semibold">
                      {`Warning: This account owns ${deletingUser.targets_count} targets and ${deletingUser.recordings_count} recordings.`}
                    </p>
                  ) : null}
                  <span className="block">
                    This action cannot be undone. All target tracking subscriptions and recording
                    links belonging to this user will be removed.
                  </span>
                  {(deletingUser.targets_count > 0 || deletingUser.recordings_count > 0) &&
                  currentUser ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      className="mt-1 border-destructive/40 bg-background text-foreground hover:bg-muted"
                      onClick={() => {
                        const target = deletingUser;
                        setDeletingUser(null);
                        setMergingUser(target);
                      }}
                    >
                      <GitMerge className="h-3 w-3 text-signal" aria-hidden="true" />
                      Switch to Merge Data & Safe Delete
                    </Button>
                  ) : null}
                </div>
              </div>
            </div>
          }
          destructive
          loading={deleteMutation.isPending}
          confirmLabel="Delete User"
          cancelLabel="Cancel"
          onConfirm={() => deleteMutation.mutate(deletingUser.id)}
        />
      ) : null}
    </>
  );
}
