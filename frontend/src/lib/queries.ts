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
import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import { ApiError } from "@/lib/api-error";
import type { PlatformOut, TargetOut, WebhookOut } from "@/lib/api-types";
import {
  getGlobalQueryClient,
  invalidateLiveQueries,
  purgeGlobalQueryCache,
  setGlobalQueryClient,
} from "@/lib/query-client";
import { platformsRepository, targetsRepository, webhooksRepository } from "@/lib/repositories";

export { getGlobalQueryClient, invalidateLiveQueries, purgeGlobalQueryCache, setGlobalQueryClient };

/* ----------------------------- query keys -------------------------------- */

export const qk = {
  targets: () => ["targets"] as const,
  target: (id: string) => ["target", id] as const,
  targetSessions: (id: string, limit: number | undefined) =>
    ["target-sessions", id, limit ?? null] as const,
  platforms: () => ["platforms"] as const,
  webhooks: () => ["webhooks"] as const,
  recordings: (query: Record<string, unknown>) => ["recordings", query] as const,
  recording: (id: string) => ["recording", id] as const,
  overview: (recentLimit: number) => ["overview", recentLimit] as const,
  recordingBundle: (id: string) => ["recording-bundle", id] as const,
  playback: (id: string) => ["playback", id] as const,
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
  setData: (updater: T | ((current: T | null) => T)) => void;
};

function mapQuery<T>(result: UseQueryResult<T, Error>): AsyncState<T> {
  return {
    data: (result.data as T | undefined) ?? null,
    error: result.error ?? null,
    loading: result.isFetching,
    initialLoading: result.isPending && result.data === undefined,
    refetch: () => void result.refetch(),
    setData: () => {
      /* read-only view; use invalidation() de cap nhat sau mutation */
    },
  };
}

export function useRepoQuery<T>(key: readonly unknown[], loader: () => Promise<T>): AsyncState<T> {
  const result = useQuery<T, Error>({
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
  return mapQuery(result);
}

/* --------------------------- domain hooks -------------------------------- */

export function useTargets() {
  return useRepoQuery<TargetOut[]>(qk.targets(), () => targetsRepository.list());
}

export function usePlatforms() {
  return useRepoQuery<PlatformOut[]>(qk.platforms(), () => platformsRepository.list());
}

export function useWebhooks() {
  return useRepoQuery<WebhookOut[]>(qk.webhooks(), () => webhooksRepository.list());
}
