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
import {
  type QueryClient,
  useQuery,
  useQueryClient,
  type UseQueryResult,
} from "@tanstack/react-query";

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
};

/* --------------------------- invalidation -------------------------------- */

export function useInvalidation() {
  const qc = useQueryClient();
  return {
    /** Huy cache cua mot nhom key bat ky; cac hook dung lai se tu fetch lai. */
    invalidate: (...keys: unknown[][]) => {
      for (const key of keys) void qc.invalidateQueries({ queryKey: key });
    },
    targets: () => void qc.invalidateQueries({ queryKey: ["targets"] }),
    recordings: () => void qc.invalidateQueries({ queryKey: ["recordings"] }),
    webhooks: () => void qc.invalidateQueries({ queryKey: ["webhooks"] }),
    platforms: () => void qc.invalidateQueries({ queryKey: ["platforms"] }),
    recordingBundle: (id: string) =>
      void qc.invalidateQueries({ queryKey: ["recording-bundle", id] }),
  };
}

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

let _globalQueryClient: QueryClient | null = null;
export function setGlobalQueryClient(qc: QueryClient) {
  _globalQueryClient = qc;
}
export function getGlobalQueryClient(): QueryClient | null {
  return _globalQueryClient;
}

let _invalidationTimer: ReturnType<typeof setTimeout> | null = null;
const _pendingKeys = new Set<string>();

export function invalidateLiveQueries(keys?: string[]) {
  if (!_globalQueryClient) return;
  const targetKeys = keys ?? ["targets", "recordings", "overview", "worker-nodes"];
  targetKeys.forEach((k) => _pendingKeys.add(k));

  if (_invalidationTimer !== null) clearTimeout(_invalidationTimer);
  _invalidationTimer = setTimeout(() => {
    if (!_globalQueryClient) return;
    _pendingKeys.forEach((key) => {
      void _globalQueryClient!.invalidateQueries({ queryKey: [key] });
    });
    _pendingKeys.clear();
    _invalidationTimer = null;
  }, 600);
}

export function useRepoQuery<T>(key: readonly unknown[], loader: () => Promise<T>): AsyncState<T> {
  const result = useQuery<T, Error>({
    queryKey: key,
    queryFn: loader,
    // Realtime invalidation duoc dieu phoi boi SSE stream qua invalidateLiveQueries
    staleTime: 30000,
    gcTime: 600000,
    retry: 1,
    refetchOnWindowFocus: false,
  });
  return mapQuery(result);
}

/* --------------------------- domain hooks -------------------------------- */

import {
  platformsRepository,
  recordingsRepository,
  targetsRepository,
  webhooksRepository,
} from "@/lib/repositories";
import type {
  PlatformOut,
  RecordingListQuery,
  RecordingOut,
  TargetOut,
  WebhookOut,
} from "@/lib/api-types";

export function useTargets() {
  return useRepoQuery<TargetOut[]>(qk.targets(), () => targetsRepository.list());
}

export function usePlatforms() {
  return useRepoQuery<PlatformOut[]>(qk.platforms(), () => platformsRepository.list());
}

export function useWebhooks() {
  return useRepoQuery<WebhookOut[]>(qk.webhooks(), () => webhooksRepository.list());
}

export function useTargetSessions(targetId: string, limit?: number) {
  return useRepoQuery(qk.targetSessions(targetId, limit), () =>
    targetsRepository.listSessions(targetId, { limit }),
  );
}

export function useRecordings(query: RecordingListQuery = {}) {
  return useRepoQuery<RecordingOut[]>(qk.recordings(query), () => recordingsRepository.list(query));
}
