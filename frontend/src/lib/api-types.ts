/**
 * TypeScript mirror of the backend DTOs (BACKEND_API_DOCUMENTATION.md §6).
 *
 * Rules followed here:
 * - One type per documented Pydantic schema, same field names, same nullability.
 * - Entity-only columns (retry_count, phase, progress_*, checksum, segment_count,
 *   display_name, avatar_url, secret, created_at on webhooks…) are NOT included:
 *   they never cross the API boundary.
 * - QualityPref and EventType enums are never enumerated in the doc, so they are
 *   typed as string aliases instead of invented unions.
 */

export type Uuid = string;
export type UtcDatetime = string;

/** Doc references `QualityPref` but never lists its members. */
export type QualityPref = string;
/** Doc references `EventType` but never lists its members. */
export type EventType = string;

/* ------------------------------- targets --------------------------------- */

export type TargetCreate = {
  /** default 'tiktok' */
  platform?: string;
  /** required — empty value returns 422 error.target_username_required */
  username: string;
};

export type TargetUpdate = {
  enabled?: boolean | null;
  quality_pref?: QualityPref | null;
  /** ge=5, le=3600 */
  check_interval_seconds?: number | null;
};

export type TargetOut = {
  id: Uuid;
  platform: string;
  username: string;
  /** Ten hien thi lay tu adapter discovery khi tao target (co the null). */
  display_name: string | null;
  /** Avatar CDN cua nen tang; null neu chua enrich duoc. */
  avatar_url: string | null;
  status: string;
  quality_pref: QualityPref;
  check_interval_seconds: number;
  last_checked_at: UtcDatetime | null;
  last_live_at: UtcDatetime | null;
  is_live: boolean;
};

export type TargetDeleteOut = {
  detail: string;
  purged: boolean;
  archived: boolean;
  stopped_sessions: string[];
  deleting_recordings: string[];
};

/* ------------------------------- sessions -------------------------------- */

export type SessionOut = {
  id: Uuid;
  target_id: Uuid;
  status: string;
  room_external_id: string | null;
  worker_id: string | null;
  started_at: UtcDatetime | null;
  ended_at: UtcDatetime | null;
  heartbeat_at: UtcDatetime | null;
  quality: string | null;
  error_message: string | null;
  created_at: UtcDatetime;
};

/* ------------------------------ recordings -------------------------------- */

export type RecordingOut = {
  id: Uuid;
  session_id: Uuid;
  storage_key: string;
  thumbnail_key: string | null;
  file_size_bytes: number | null;
  duration_seconds: number | null;
  resolution: string | null;
  video_codec: string | null;
  audio_codec: string | null;
  format: string;
  storage_tier: string;
  state: string;
  delete_progress_done: number;
  delete_progress_total: number;
  delete_error: string | null;
  created_at: UtcDatetime;
};

export type RecordingListQuery = {
  target_id?: Uuid;
  /** ge=1, le=200, default 50 */
  limit?: number;
  /** ge=0, default 0 */
  offset?: number;
};

/**
 * Job export MP4.
 *
 * Hinh dang lay tu backend that (`POST /recordings/{id}/export-jobs` va
 * `GET /recordings/export-jobs/{job_id}`), khong phai `{status, progress}` nhu
 * type cu doan sai: POST tra ve state/percent/queue_position/cached, GET tra ve
 * thanh them phase + download_url khi da xong.
 */
export type ExportJobOut = {
  job_id: string;
  state: "queued" | "running" | "done" | "failed" | string;
  phase?: string;
  percent?: number;
  queue_position?: number;
  downloaded?: number;
  download_total?: number;
  out_time_seconds?: number;
  duration_seconds?: number | null;
  error?: string | null;
  /** Link da ky, chi co khi state === "done". Tai duoc khong can header. */
  download_url?: string | null;
  cached?: boolean;
};

/* ------------------------------- webhooks --------------------------------- */

export type WebhookCreate = {
  url: string;
  event_types: EventType[];
  target_id?: Uuid | null;
  secret?: string | null;
};

export type WebhookOut = {
  id: Uuid;
  url: string;
  event_types: string[];
  target_id: Uuid | null;
  is_enabled: boolean;
};

/* ------------------------------- platforms -------------------------------- */

export type PlatformOut = {
  code: string;
  display_name: string;
  is_enabled: boolean;
};

/* ------------------------------- discovery -------------------------------- */

export type ProfileSuggestionOut = {
  platform: string;
  username: string;
  display_name: string | null;
  avatar_url: string | null;
  follower_count: number | null;
  is_live: boolean;
  room_id: string | null;
  profile_url: string | null;
  verified: boolean;
};

export type ProfileSearchOut = {
  query: string;
  platform: string;
  supported: boolean;
  cached: boolean;
  results: ProfileSuggestionOut[];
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
