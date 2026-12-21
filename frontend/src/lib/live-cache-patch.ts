/**
 * Surgical TanStack Query cache patchers.
 *
 * Updates ONLY the specific entity/row that changed (in-place) while preserving
 * referential equality for every untouched row in cached lists, so React.memo
 * row/card/panel components skip re-rendering untouched parts of the page.
 */
import type { QueryClient } from "@tanstack/react-query";

import type {
  RecordingOut,
  SessionOut,
  TargetOut,
  WebhookOut,
  WorkerNodeWithInfo,
} from "@/lib/api-types";
import type { AdminBillingSummaryResponse } from "@/lib/repositories/billing";
import type { UserAdminItem, UserListResponse } from "@/lib/repositories/users";
import type { UserProfile } from "@/lib/use-current-user";
import { qk } from "@/lib/queries";

export type OverviewLiveData = {
  sessions: SessionOut[];
  liveCount: number;
  recordingCount: number;
};

export type RecordingsPageRawData = {
  recordings: RecordingOut[];
  sessionsById: Record<string, SessionOut>;
  targets: TargetOut[];
  pageLength: number;
  hasMore: boolean;
  total?: number | null;
};

type ProxyItemLike = {
  url: string;
  is_available?: boolean;
};

type ProxyPoolLike = {
  total_count: number;
  available_count: number;
  strategy: string;
  proxies: ProxyItemLike[];
};

function updateItemById<T extends { id: string }>(
  list: T[] | undefined,
  id: string,
  updater: (item: T) => T,
): T[] | undefined {
  if (!Array.isArray(list)) return list;
  let changed = false;
  const next = list.map((item) => {
    if (item.id !== id) return item;
    const updated = updater(item);
    if (updated !== item) changed = true;
    return updated;
  });
  return changed ? next : list;
}

function removeItemsById<T extends { id: string }>(
  list: T[] | undefined,
  ids: ReadonlySet<string>,
): T[] | undefined {
  if (!Array.isArray(list) || ids.size === 0) return list;
  const next = list.filter((item) => !ids.has(item.id));
  return next.length === list.length ? list : next;
}

/* ------------------------------ Targets ---------------------------------- */

export function patchTargetLiveInCache(
  qc: QueryClient | null,
  targetId: string,
  isLive: boolean,
  at?: string,
): void {
  if (!qc || !targetId) return;
  let liveDelta = 0;

  qc.setQueriesData<TargetOut[]>({ queryKey: ["targets"] }, (prev) => {
    if (!Array.isArray(prev)) return prev;
    let changed = false;
    const next = prev.map((t) => {
      if (t.id !== targetId) return t;
      if (t.is_live === isLive) return t;
      changed = true;
      liveDelta = isLive ? 1 : -1;
      return {
        ...t,
        is_live: isLive,
        ...(isLive && at ? { last_live_at: at } : {}),
      };
    });
    return changed ? next : prev;
  });

  qc.setQueriesData<TargetOut>({ queryKey: ["target", targetId] }, (prev) => {
    if (!prev || prev.is_live === isLive) return prev;
    return {
      ...prev,
      is_live: isLive,
      ...(isLive && at ? { last_live_at: at } : {}),
    };
  });

  if (liveDelta !== 0) {
    qc.setQueryData<OverviewLiveData>(qk.overviewLive(), (prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        liveCount: Math.max(0, prev.liveCount + liveDelta),
      };
    });
  }
}

export function patchTargetInCache(
  qc: QueryClient | null,
  targetId: string,
  patch: Partial<TargetOut>,
): void {
  if (!qc || !targetId) return;
  qc.setQueriesData<TargetOut[]>({ queryKey: ["targets"] }, (prev) =>
    updateItemById(prev, targetId, (t) => ({ ...t, ...patch })),
  );
  qc.setQueriesData<TargetOut>({ queryKey: ["target", targetId] }, (prev) =>
    prev ? { ...prev, ...patch } : prev,
  );
  qc.setQueriesData<TargetOut[]>({ queryKey: ["admin-user-targets"] }, (prev) =>
    updateItemById(prev, targetId, (t) => ({ ...t, ...patch })),
  );
}

export function prependTargetInCache(qc: QueryClient | null, created: TargetOut): void {
  if (!qc) return;
  let inserted = false;
  const applyPrepend = (prev: TargetOut[] | undefined): TargetOut[] | undefined => {
    if (!Array.isArray(prev)) return prev;
    const existingIdx = prev.findIndex((t) => t.id === created.id);
    if (existingIdx >= 0) {
      const next = prev.slice();
      next[existingIdx] = created;
      return next;
    }
    inserted = true;
    return [created, ...prev];
  };
  // Patch both the default (mine) list and the Overview platform-wide list.
  qc.setQueriesData<TargetOut[]>({ queryKey: ["targets"] }, applyPrepend);
  if (qc.getQueryData<TargetOut[]>(qk.targets()) === undefined) {
    qc.setQueryData<TargetOut[]>(qk.targets(), [created]);
    inserted = true;
  }
  qc.setQueryData<TargetOut>(qk.target(created.id), created);
  if (inserted) {
    qc.setQueryData<UserProfile>(qk.currentUser(), (prev) =>
      prev && typeof prev.targets_used === "number"
        ? { ...prev, targets_used: prev.targets_used + 1 }
        : prev,
    );
  }
}

export function removeTargetsFromCache(
  qc: QueryClient | null,
  targetIds: ReadonlyArray<string>,
): void {
  if (!qc || targetIds.length === 0) return;
  const idSet = new Set(targetIds);
  const removedIds = new Set<string>();

  qc.setQueriesData<TargetOut[]>({ queryKey: ["targets"] }, (prev) => {
    if (!Array.isArray(prev)) return prev;
    const next = prev.filter((t) => !idSet.has(t.id));
    if (next.length === prev.length) return prev;
    for (const t of prev) {
      if (idSet.has(t.id)) removedIds.add(t.id);
    }
    return next;
  });
  const removedCount = removedIds.size;

  for (const id of idSet) {
    qc.removeQueries({ queryKey: ["target", id] });
  }

  if (removedCount > 0) {
    qc.setQueryData<UserProfile>(qk.currentUser(), (prev) =>
      prev && typeof prev.targets_used === "number"
        ? { ...prev, targets_used: Math.max(0, prev.targets_used - removedCount) }
        : prev,
    );
  }
}

/* ----------------------------- Recordings -------------------------------- */

function applyRecordingPatch(rec: RecordingOut, patch: Partial<RecordingOut>): RecordingOut {
  let changed = false;
  for (const key of Object.keys(patch) as Array<keyof RecordingOut>) {
    if (rec[key] !== patch[key]) {
      changed = true;
      break;
    }
  }
  return changed ? { ...rec, ...patch } : rec;
}

export function patchRecordingInCache(
  qc: QueryClient | null,
  recordingId: string,
  patch: Partial<RecordingOut>,
): void {
  if (!qc || !recordingId) return;

  qc.setQueryData<RecordingOut>(qk.recording(recordingId), (prev) =>
    prev ? applyRecordingPatch(prev, patch) : prev,
  );

  qc.setQueriesData<RecordingOut[]>({ queryKey: ["recordings"] }, (prev) =>
    updateItemById(prev, recordingId, (r) => applyRecordingPatch(r, patch)),
  );

  qc.setQueriesData<RecordingOut[]>({ queryKey: ["target-recordings-sidebar"] }, (prev) =>
    updateItemById(prev, recordingId, (r) => applyRecordingPatch(r, patch)),
  );

  qc.setQueriesData<RecordingOut[]>({ queryKey: ["overview-recordings"] }, (prev) =>
    updateItemById(prev, recordingId, (r) => applyRecordingPatch(r, patch)),
  );

  qc.setQueriesData<RecordingsPageRawData>({ queryKey: ["recordings-page"] }, (prev) => {
    if (!prev || !Array.isArray(prev.recordings)) return prev;
    const nextRecs = updateItemById(prev.recordings, recordingId, (r) =>
      applyRecordingPatch(r, patch),
    );
    if (!nextRecs || nextRecs === prev.recordings) return prev;
    return { ...prev, recordings: nextRecs };
  });

  qc.setQueriesData<{ rows: RecordingOut[]; hasMore: boolean; total?: number | null }>(
    { queryKey: ["admin-user-recordings-page"] },
    (prev) => {
      if (!prev || !Array.isArray(prev.rows)) return prev;
      const nextRows = updateItemById(prev.rows, recordingId, (r) => applyRecordingPatch(r, patch));
      if (!nextRows || nextRows === prev.rows) return prev;
      return { ...prev, rows: nextRows };
    },
  );
  qc.setQueriesData<{ rows: RecordingOut[]; hasMore: boolean; total?: number | null }>(
    { queryKey: ["target-recordings-page"] },
    (prev) => {
      if (!prev || !Array.isArray(prev.rows)) return prev;
      const nextRows = updateItemById(prev.rows, recordingId, (r) => applyRecordingPatch(r, patch));
      if (!nextRows || nextRows === prev.rows) return prev;
      return { ...prev, rows: nextRows };
    },
  );
}

export function removeRecordingsFromCache(
  qc: QueryClient | null,
  recordingIds: ReadonlyArray<string>,
): void {
  if (!qc || recordingIds.length === 0) return;
  const idSet = new Set(recordingIds);

  qc.setQueriesData<RecordingOut[]>({ queryKey: ["recordings"] }, (prev) =>
    removeItemsById(prev, idSet),
  );

  qc.setQueriesData<RecordingOut[]>({ queryKey: ["target-recordings-sidebar"] }, (prev) =>
    removeItemsById(prev, idSet),
  );

  qc.setQueriesData<RecordingOut[]>({ queryKey: ["overview-recordings"] }, (prev) =>
    removeItemsById(prev, idSet),
  );

  qc.setQueriesData<RecordingsPageRawData>({ queryKey: ["recordings-page"] }, (prev) => {
    if (!prev || !Array.isArray(prev.recordings)) return prev;
    const nextRecs = removeItemsById(prev.recordings, idSet);
    if (!nextRecs || nextRecs === prev.recordings) return prev;
    const removedCount = prev.recordings.length - nextRecs.length;
    return {
      ...prev,
      recordings: nextRecs,
      pageLength: nextRecs.length,
      ...(typeof prev.total === "number" ? { total: Math.max(0, prev.total - removedCount) } : {}),
    };
  });

  qc.setQueriesData<{ rows: RecordingOut[]; hasMore: boolean; total?: number | null }>(
    { queryKey: ["admin-user-recordings-page"] },
    (prev) => {
      if (!prev || !Array.isArray(prev.rows)) return prev;
      const nextRows = removeItemsById(prev.rows, idSet);
      if (!nextRows || nextRows === prev.rows) return prev;
      const removedCount = prev.rows.length - nextRows.length;
      return {
        ...prev,
        rows: nextRows,
        ...(typeof prev.total === "number"
          ? { total: Math.max(0, prev.total - removedCount) }
          : {}),
      };
    },
  );

  qc.setQueriesData<{ rows: RecordingOut[]; hasMore: boolean; total?: number | null }>(
    { queryKey: ["target-recordings-page"] },
    (prev) => {
      if (!prev || !Array.isArray(prev.rows)) return prev;
      const nextRows = removeItemsById(prev.rows, idSet);
      if (!nextRows || nextRows === prev.rows) return prev;
      const removedCount = prev.rows.length - nextRows.length;
      return {
        ...prev,
        rows: nextRows,
        ...(typeof prev.total === "number"
          ? { total: Math.max(0, prev.total - removedCount) }
          : {}),
      };
    },
  );
}

/* ------------------------------- Nodes ----------------------------------- */

export function patchNodeInCache(
  qc: QueryClient | null,
  nodeId: string,
  patch: Partial<WorkerNodeWithInfo>,
): void {
  if (!qc || !nodeId) return;
  qc.setQueryData<WorkerNodeWithInfo[]>(qk.workerNodes(), (prev) =>
    updateItemById(prev, nodeId, (n) => ({ ...n, ...patch })),
  );
  qc.setQueryData<WorkerNodeWithInfo>(qk.workerNodeDetail(nodeId), (prev) =>
    prev ? { ...prev, ...patch } : prev,
  );
}

export function removeNodeFromCache(qc: QueryClient | null, nodeId: string): void {
  if (!qc || !nodeId) return;
  const idSet = new Set([nodeId]);
  qc.setQueryData<WorkerNodeWithInfo[]>(qk.workerNodes(), (prev) => removeItemsById(prev, idSet));
  qc.removeQueries({ queryKey: qk.workerNodeDetail(nodeId) });
}

/* ------------------------------- Users ----------------------------------- */

export function patchUserInCache(qc: QueryClient | null, updated: UserAdminItem): void {
  if (!qc) return;
  qc.setQueriesData<UserListResponse>({ queryKey: ["admin-users-list"] }, (prev) => {
    if (!prev || !Array.isArray(prev.items)) return prev;
    const nextItems = updateItemById(prev.items, updated.id, () => updated);
    if (!nextItems || nextItems === prev.items) return prev;
    return { ...prev, items: nextItems };
  });
}

export function removeUserFromCache(qc: QueryClient | null, userId: string): void {
  if (!qc || !userId) return;
  const idSet = new Set([userId]);
  qc.setQueriesData<UserListResponse>({ queryKey: ["admin-users-list"] }, (prev) => {
    if (!prev || !Array.isArray(prev.items)) return prev;
    const nextItems = removeItemsById(prev.items, idSet);
    if (!nextItems || nextItems === prev.items) return prev;
    return {
      ...prev,
      items: nextItems,
      total: Math.max(0, prev.total - (prev.items.length - nextItems.length)),
    };
  });
}

export function patchBillingOrderRefundedInCache(qc: QueryClient | null, orderCode: string): void {
  if (!qc || !orderCode) return;
  qc.setQueryData<AdminBillingSummaryResponse | null>(qk.overviewBilling(), (prev) => {
    if (!prev) return prev;
    let changed = false;
    const nextOrders = prev.recent_orders.map((ord) => {
      if (ord.order_code !== orderCode || ord.status === "refunded") return ord;
      changed = true;
      return { ...ord, status: "refunded" as const };
    });
    if (!changed) return prev;
    return {
      ...prev,
      recent_orders: nextOrders,
      refunded_orders_count: prev.refunded_orders_count + 1,
      paid_orders_count: Math.max(0, prev.paid_orders_count - 1),
    };
  });
}

/* ------------------------------ Proxies ---------------------------------- */

export function removeProxyFromCache(qc: QueryClient | null, proxyUrl: string): void {
  if (!qc || !proxyUrl) return;
  qc.setQueryData<ProxyPoolLike>(qk.proxies(), (prev) => {
    if (!prev || !Array.isArray(prev.proxies)) return prev;
    const removed = prev.proxies.find((p) => p.url === proxyUrl);
    if (!removed) return prev;
    const nextProxies = prev.proxies.filter((p) => p.url !== proxyUrl);
    return {
      ...prev,
      proxies: nextProxies,
      total_count: Math.max(0, prev.total_count - 1),
      available_count: removed.is_available
        ? Math.max(0, prev.available_count - 1)
        : prev.available_count,
    };
  });
}

/* ------------------------------ Webhooks --------------------------------- */

export function prependWebhookInCache(qc: QueryClient | null, created: WebhookOut): void {
  if (!qc) return;
  qc.setQueryData<WebhookOut[]>(qk.webhooks(), (prev) => {
    if (!Array.isArray(prev)) return [created];
    if (prev.some((w) => w.id === created.id)) return prev;
    return [created, ...prev];
  });
}

export function removeWebhookFromCache(qc: QueryClient | null, webhookId: string): void {
  if (!qc || !webhookId) return;
  const idSet = new Set([webhookId]);
  qc.setQueryData<WebhookOut[]>(qk.webhooks(), (prev) => removeItemsById(prev, idSet));
}
