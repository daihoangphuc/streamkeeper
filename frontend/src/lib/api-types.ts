/**
 * TypeScript mirror cua backend DTOs — SINH TU DONG tu openapi.json.
 *
 * Quy trinh de dong bo BE <-> FE (het drift vi tho tay):
 *   1. Dump spec:  (backend) apps.api.main.app.openapi() -> frontend/openapi.json
 *   2. Codegen:    npm run generate:api
 * File nay chi la lop re-export co ten ngan cho toan bo app dung; KHONG dinh
 * nghia field tay o day nua. Neu field doi, sua BE schema roi chay lai codegen.
 *
 * Ngoai le con giu tay: RecordingListQuery / DiscoverySearchQuery (query params
 * inline trong openapi, khong nam trong components.schemas) va API_LIMITS
 * (hang so UI).
 */
import type { components } from "@/lib/api-schema.gen";

type Schemas = components["schemas"];

/* ------------------------------- entities -------------------------------- */

export type TargetCreate = Schemas["TargetCreate"];
export type TargetBulkCreate = Schemas["TargetBulkCreate"];
export type TargetBulkCreateOut = Schemas["TargetBulkCreateOut"];
export type TargetUpdate = Schemas["TargetUpdate"];
export type TargetOut = Schemas["TargetOut"];
export type TargetDeleteOut = Schemas["TargetDeleteOut"];
export type TargetBulkDeleteOut = Schemas["TargetBulkDeleteOut"];
export type TargetStopOut = Schemas["TargetStopOut"];
export type SessionOut = Schemas["SessionOut"];
export type RecordingOut = Schemas["RecordingOut"];
export type RecordingDeleteOut = Schemas["RecordingDeleteOut"];
export type RecordingBulkDeleteOut = Schemas["RecordingBulkDeleteOut"];
export type TargetStorageOut = {
  username: string;
  display_name?: string | null;
  bytes: number;
  count: number;
};
export type ArchiveStorageOut = Schemas["ArchiveStorageOut"] & {
  top_targets?: TargetStorageOut[];
};
export type ArchiveDayOut = Schemas["ArchiveDayOut"];
export type ExportJobOut = Schemas["ExportJobOut"];
export type WebhookCreate = Schemas["WebhookCreate"];
export type WebhookOut = Schemas["WebhookOut"];
export type PlatformOut = Schemas["PlatformOut"];
export type ProfileSuggestionOut = Schemas["ProfileSuggestionOut"];
export type ProfileSearchOut = Schemas["ProfileSearchOut"];
export type PlaybackOut = Schemas["PlaybackOut"];
export type MediaUrlOut = Schemas["MediaUrlOut"];
export type EventsTicketOut = Schemas["EventsTicketOut"];

/* --------------------- system diagnostics (/system) ------------------------ */

export type SystemStatusOut = Schemas["SystemStatusOut"];
export type SystemConfigOut = Schemas["SystemConfigOut"];
export type ConfigGroupOut = Schemas["ConfigGroupOut"];
export type ConfigItemOut = Schemas["ConfigItemOut"];
export type LogTicketOut = Schemas["LogTicketOut"];

/* -------------------------- edge nodes (/nodes) --------------------------- */

export type WorkerNodeOut = Schemas["NodeResponse"];
export type WorkerNodeDetailOut = Schemas["NodeDetailResponse"];
export type NodeActiveSessionOut = Schemas["NodeActiveSessionItem"];
export type NodeUpdate = Schemas["NodeUpdateRequest"];

/** `GET /api/v1/nodes/auth-secret` trả `dict[str, Any]` — giữ tay ở FE. */
export type NodeAuthSecretOut = {
  auth_token: string;
  fingerprint: string;
  is_configured: boolean;
};

/**
 * Ngoại lệ giữ tay (đồng bộ với file chính): `system_info` trên BE là
 * `dict[str, Any]` nên codegen chỉ thấy `unknown`. Shape dưới đây là contract
 * thực tế do Rust edge worker đẩy lên (edge-worker/src/telemetry.rs) — chỉ TRUY CẬP
 * tuỳ chọn bằng `?.`, không giả định field nào bắt buộc phải có.
 */
export interface NodeSystemCpu {
  model?: string;
  cores?: number;
  quota_cores?: number | null;
  logical_cores?: number;
  threads?: number;
  architecture?: string;
  arch?: string;
  cpu_percent?: number;
  source?: string;
}

export interface NodeSystemMemory {
  total_gb?: number;
  used_gb?: number;
  available_gb?: number;
  total_mb?: number;
  used_mb?: number;
  percent?: number;
  source?: string;
  swap_total_gb?: number;
  swap_used_gb?: number;
  swap_free_gb?: number;
}

export interface NodeSystemDisk {
  total_gb?: number;
  free_gb?: number;
  used_gb?: number;
  percent?: number;
  scratch_dir?: string;
}

export interface NodeSystemOs {
  distro?: string;
  host_os?: string;
  kernel?: string;
  cloud_provider?: string;
  is_container?: boolean;
  environment?: string;
}

export interface NodeSystemRuntime {
  python_version?: string;
  ffmpeg_version?: string;
  node_agent_version?: string;
  uptime_seconds?: number;
  uptime_human?: string;
  uptime_scope?: string;
}

export interface NodeSystemGeo {
  country?: string;
  country_code?: string;
  city?: string;
  ip?: string;
  isp?: string;
}

export interface NodeSystemInfo {
  cpu?: NodeSystemCpu;
  memory?: NodeSystemMemory;
  disk?: NodeSystemDisk;
  os?: NodeSystemOs;
  runtime?: NodeSystemRuntime;
  geo?: NodeSystemGeo;
}

export interface NodeSchedulerInfo {
  tier: number;
  tier_label: string;
  hardware_weight: number;
  health_multiplier: number;
  effective_weight: number;
  tier_share_pct: number;
}

/** `system_info` dạng có kiểu; BE luôn trả ít nhất fallback telemetry. */
export type WorkerNodeWithInfo = Omit<WorkerNodeOut, "system_info"> & {
  system_info?: NodeSystemInfo;
  scheduler?: NodeSchedulerInfo | null;
};
export type WorkerNodeDetailWithInfo = Omit<WorkerNodeDetailOut, "system_info"> & {
  system_info?: NodeSystemInfo;
  scheduler?: NodeSchedulerInfo | null;
};

/** Doc references `QualityPref` — sinh tu dung enum cua BE. */
export type QualityPref = Schemas["QualityPref"];
/** Doc references `EventType` — sinh tu dung enum cua BE. */
export type EventType = Schemas["EventType"];

export type Uuid = string;
export type UtcDatetime = string;

/* --------------------------- query param types --------------------------- */

export type RecordingListQuery = {
  target_id?: Uuid;
  /** ge=1, le=200, default 50 */
  limit?: number;
  /** ge=0, default 0 */
  offset?: number;
};

export type DiscoverySearchQuery = {
  /** max_length=80 */
  q?: string;
  /** default 'tiktok' */
  platform?: string;
  /** ge=1, le=20 */
  limit?: number;
};

/* -------------------------- documented constraints ------------------------ */

export const API_LIMITS = {
  checkIntervalSeconds: { min: 5, max: 3600 },
  discoveryQueryMaxLength: 80,
  discoveryLimit: { min: 1, max: 20 },
  recordingsLimit: { min: 1, max: 200, default: 50 },
} as const;
