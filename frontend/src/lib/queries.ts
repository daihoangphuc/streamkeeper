/**
 * TanStack Query layer cho repository data.
 *
 * Truoc day moi route tu dung `useAsyncData` (fetch tay, refetch tay qua
 * props) — khong co cache chia se, khong co invalidation, moi trang tai lai
 * du lieu cua rieng minh. Layer nay chay tren @tanstack/react-query ma package
 * da co san trong bundle nhung chua ai dung:
 *  - cache chia se giua cac trang cung key (targets duoc load 1 lan trong 10s)
 *  - `invalidate()` sau mutation thay vi truyen refetch tay
 *  - retry/staleTime tu cau hinh QueryClient o router.tsx
 *
 * API tra ve giu DUNG shape cua useAsyncData (data/error/loading/initialLoading/
 * refetch) de route chi doi dong import, khong phai doi toan bo JSX.
 */
import { useCallback, useMemo } from "react";
import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import { ApiError } from "@/lib/api-error";
import type { PlatformOut, TargetOut, WebhookOut } from "@/lib/api-types";
import {
  getGlobalQueryClient,
  invalidateLiveQueries,
  purgeGlobalQueryCache,
  scheduleCalmReconcile,
  setGlobalQueryClient,
} from "@/lib/query-client";
import { platformsRepository } from "@/lib/repositories/platforms";
import { targetsRepository } from "@/lib/repositories/targets";
import { webhooksRepository } from "@/lib/repositories/webhooks";

export {
  getGlobalQueryClient,
  invalidateLiveQueries,
  purgeGlobalQueryCache,
  scheduleCalmReconcile,
  setGlobalQueryClient,
};

/* ----------------------------- query keys -------------------------------- */

export const qk = {
  currentUser: () => ["current-user-profile"] as const,
  targets: (scope?: "mine" | "all") =>
    scope === "all" ? (["targets", "all"] as const) : (["targets"] as const),
  target: (id: string, userId?: string) =>
    userId ? (["target", id, userId] as const) : (["target", id] as const),
  targetSessions: (id: string, limit: number | undefined) =>
    ["target-sessions", id, limit ?? null] as const,
  targetRecordingsPage: (targetId: string, query: Record<string, unknown>) =>
    ["target-recordings-page", targetId, query] as const,
  targetRecordingsSidebar: (targetId: string, userId?: string) =>
    userId
      ? (["target-recordings-sidebar", targetId, userId] as const)
      : (["target-recordings-sidebar", targetId] as const),
  platforms: () => ["platforms"] as const,
  webhooks: () => ["webhooks"] as const,
  recordings: (query: Record<string, unknown>) => ["recordings", query] as const,
  recordingsPage: (query: Record<string, unknown>) => ["recordings-page", query] as const,
  recording: (id: string) => ["recording", id] as const,
  sessionsLookup: () => ["sessions-lookup"] as const,
  overview: (recentLimit: number) => ["overview", recentLimit] as const,
  overviewLive: () => ["overview-live"] as const,
  overviewRecordings: (recentLimit: number) => ["overview-recordings", recentLimit] as const,
  overviewStorage: (days: number) => ["overview-storage", days] as const,
  overviewBilling: () => ["overview-billing"] as const,
  recordingBundle: (id: string) => ["recording-bundle", id] as const,
  playback: (id: string) => ["playback", id] as const,
  workerNodes: () => ["worker-nodes"] as const,
  workerNodeDetail: (id: string | null) => ["worker-node-detail", id] as const,
  users: (params?: {
    page?: number;
    pageSize?: number;
    q?: string;
    role?: string;
    plan?: string;
  }) =>
    params
      ? ([
          "admin-users-list",
          params.page,
          params.pageSize,
          params.q ?? "",
          params.role ?? "all",
          params.plan ?? "all",
        ] as const)
      : (["admin-users-list"] as const),
  userWorkspace: (userId: string) => ["admin-user-workspace", userId] as const,
  userTargets: (userId: string) => ["admin-user-targets", userId] as const,
  userRecordingsPage: (userId: string, query: Record<string, unknown>) =>
    ["admin-user-recordings-page", userId, query] as const,
  proxies: () => ["proxy-pool"] as const,
  captchaStatus: () => ["captcha-status"] as const,
  systemStatus: () => ["system", "status"] as const,
  systemConfig: () => ["system", "config"] as const,
  s3Storage: () => ["s3-storage-config"] as const,
  discovery: (query: string, platform: string) => ["discovery-search", query, platform] as const,
};

/* ------------------------------ hooks ------------------------------------ */

export type AsyncState<T> = {
  data: T | null;
  error: unknown;
  /** True while any load is running (including a refetch). */
  loading: boolean;
  /** True only for the very first load, when nothing is on screen yet. */
  initialLoading: boolean;
  refetch: () => void;
};

export function useRepoQuery<T>(key: readonly unknown[], loader: () => Promise<T>): AsyncState<T> {
  const result: UseQueryResult<T, Error> = useQuery<T, Error>({
    queryKey: key,
    queryFn: loader,
    // Realtime invalidation duoc dieu phoi boi SSE stream qua invalidateLiveQueries
    staleTime: 30000,
    gcTime: 600000,
    retry: (failureCount, error) => {
      if (
        error instanceof ApiError &&
        (error.status === 401 || error.status === 403 || error.status === 429)
      ) {
        return false;
      }
      return failureCount < 1;
    },
    refetchOnWindowFocus: false,
  });
  const rawRefetch = result.refetch;
  const refetch = useCallback(() => {
    void rawRefetch();
  }, [rawRefetch]);
  return useMemo(
    () => ({
      data: (result.data as T | undefined) ?? null,
      error: result.error ?? null,
      loading: result.isFetching,
      initialLoading: result.isPending && result.data === undefined,
      refetch,
    }),
    [result.data, result.error, result.isFetching, result.isPending, refetch],
  );
}

/* --------------------------- domain hooks -------------------------------- */

export function useTargets(scope: "mine" | "all" = "mine") {
  return useRepoQuery<TargetOut[]>(qk.targets(scope), () =>
    targetsRepository.list(scope === "all" ? { scope: "all" } : undefined),
  );
}

export function usePlatforms() {
  return useRepoQuery<PlatformOut[]>(qk.platforms(), () => platformsRepository.list());
}

export function useWebhooks() {
  return useRepoQuery<WebhookOut[]>(qk.webhooks(), () => webhooksRepository.list());
}
