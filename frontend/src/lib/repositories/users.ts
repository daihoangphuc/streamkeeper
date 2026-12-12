import { api } from "@/lib/api-client";
import type { UserProfile } from "@/lib/use-current-user";

export interface UserAdminItem {
  id: string;
  email: string;
  name: string | null;
  picture: string | null;
  role: string;
  is_admin: boolean;
  is_env_admin?: boolean;
  is_suspended?: boolean;
  suspended_reason?: string | null;
  auth_subject: string | null;
  is_linked_oidc: boolean;
  has_api_key?: boolean;
  auth_provider?: "google" | "oidc" | "api_key" | "pending" | string;
  storage_channel_id: string | null;
  created_at: string;
  targets_count: number;
  recordings_count: number;
  paid_orders_count?: number;
  refunded_orders_count?: number;
  risk_flags?: string[];
  plan_tier: string;
  configured_plan_tier: string;
  is_plan_expired: boolean;
  is_trial?: boolean;
  is_unlimited?: boolean;
  can_record?: boolean;
  trial_days_remaining?: number | null;
  plan_expires_at: string | null;
  max_targets: number;
  max_targets_override: number | null;
  can_export_mp4: boolean;
}

export interface UserListResponse {
  items: UserAdminItem[];
  total: number;
  page: number;
  page_size: number;
}

export interface UserCreateIn {
  email: string;
  name?: string | null;
  role?: string;
  storage_channel_id?: string | null;
  plan_tier?: string | null;
  max_targets_override?: number | null;
  plan_expires_at?: string | null;
}

export interface UserUpdateIn {
  name?: string | null;
  role?: string | null;
  storage_channel_id?: string | null;
  plan_tier?: string | null;
  max_targets_override?: number | null;
  plan_expires_at?: string | null;
  is_suspended?: boolean | null;
  suspended_reason?: string | null;
}

export interface UserMergeOut {
  ok: boolean;
  message: string;
  deleted_user_id: string;
  deleted_email: string;
  target_user: UserAdminItem;
  moved_targets: number;
  deduped_targets: number;
  moved_user_recordings: number;
  moved_webhooks: number;
  moved_orders: number;
}

export interface UserWorkspaceInspectOut {
  user: UserAdminItem;
  live_targets_count: number;
  active_targets_count: number;
  paused_targets_count: number;
  total_recording_bytes: number;
  total_recording_seconds: number;
}

export interface UserS3StorageOut {
  configured: boolean;
  endpoint_url: string | null;
  region: string | null;
  bucket: string | null;
  prefix: string;
  access_key_id_masked: string | null;
  has_secret_key: boolean;
}

export interface UserS3StorageUpdateIn {
  endpoint_url?: string | null;
  region?: string | null;
  bucket?: string | null;
  access_key_id?: string | null;
  secret_access_key?: string | null;
  prefix?: string | null;
  clear?: boolean;
}

export interface UserS3StorageTestOut {
  ok: boolean;
  bucket?: string;
  region?: string;
  prefix?: string;
  probe_key?: string;
  cleaned_up?: boolean;
  error?: string;
}

export interface UserDataExportOut {
  exported_at: string;
  data_controller: string;
  data_classification: string;
  profile: Record<string, unknown>;
  watched_channels: Array<Record<string, unknown>>;
  recordings: Array<Record<string, unknown>>;
  consent_history: Array<Record<string, unknown>>;
}

export interface SelfDeleteAccountOut {
  ok: boolean;
  deleted: boolean;
  targets_detached: number;
  recordings_unlinked: number;
  orphaned_recordings_queued: number;
}

export interface FreeCheckinRenewOut {
  ok: boolean;
  renewed_days: number;
  resumed_targets: number;
  plan_expires_at: string;
  profile: UserProfile;
}

export const usersRepository = {
  async list(params?: {
    page?: number;
    page_size?: number;
    q?: string;
    role?: string;
    plan?: string;
  }): Promise<UserListResponse> {
    const searchParams: Record<string, string | number> = {};
    if (params?.page) searchParams.page = params.page;
    if (params?.page_size) searchParams.page_size = params.page_size;
    if (params?.q) searchParams.q = params.q;
    if (params?.role) searchParams.role = params.role;
    if (params?.plan) searchParams.plan = params.plan;

    return (await api.get<UserListResponse>("/api/v1/users", { query: searchParams })).data;
  },

  async detail(id: string): Promise<UserAdminItem> {
    return (await api.get<UserAdminItem>(`/api/v1/users/${id}`)).data;
  },

  async inspectWorkspace(id: string): Promise<UserWorkspaceInspectOut> {
    return (await api.get<UserWorkspaceInspectOut>(`/api/v1/users/${id}/workspace`)).data;
  },

  async create(payload: UserCreateIn): Promise<UserAdminItem> {
    return (await api.post<UserAdminItem>("/api/v1/users", payload)).data;
  },

  async update(id: string, payload: UserUpdateIn): Promise<UserAdminItem> {
    return (await api.patch<UserAdminItem>(`/api/v1/users/${id}`, payload)).data;
  },

  async merge(sourceId: string, targetUserId: string): Promise<UserMergeOut> {
    return (
      await api.post<UserMergeOut>(`/api/v1/users/${sourceId}/merge`, {
        target_user_id: targetUserId,
      })
    ).data;
  },

  async delete(id: string): Promise<{ ok: boolean; message: string }> {
    return (await api.delete<{ ok: boolean; message: string }>(`/api/v1/users/${id}`)).data;
  },

  async getS3Storage(): Promise<UserS3StorageOut> {
    return (await api.get<UserS3StorageOut>("/api/v1/users/me/storage/s3")).data;
  },

  async updateS3Storage(payload: UserS3StorageUpdateIn): Promise<UserS3StorageOut> {
    return (await api.put<UserS3StorageOut>("/api/v1/users/me/storage/s3", payload)).data;
  },

  async testS3Storage(payload?: UserS3StorageUpdateIn): Promise<UserS3StorageTestOut> {
    return (await api.post<UserS3StorageTestOut>("/api/v1/users/me/storage/s3/test", payload ?? {}))
      .data;
  },

  async renewFreeAccess(): Promise<FreeCheckinRenewOut> {
    return (await api.post<FreeCheckinRenewOut>("/api/v1/users/me/renew-free", {})).data;
  },

  async recordMyConsent(payload: {
    accepted: boolean;
    policy_version?: string;
    purposes?: string[];
  }): Promise<UserProfile> {
    return (await api.post<UserProfile>("/api/v1/users/me/consent", payload)).data;
  },

  async updateMyProfile(payload: { name: string | null }): Promise<UserProfile> {
    return (await api.patch<UserProfile>("/api/v1/users/me", payload)).data;
  },

  async exportMyData(): Promise<UserDataExportOut> {
    return (await api.get<UserDataExportOut>("/api/v1/users/me/data-export")).data;
  },

  async deleteMyAccount(payload: {
    confirm: boolean;
    withdraw_consent?: boolean;
  }): Promise<SelfDeleteAccountOut> {
    return (
      await api.delete<SelfDeleteAccountOut>("/api/v1/users/me", {
        body: payload,
      })
    ).data;
  },
};
