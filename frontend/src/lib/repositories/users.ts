import { api } from "@/lib/api-client";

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
  is_linked_auth0: boolean;
  has_api_key?: boolean;
  auth_provider?: "google" | "auth0" | "api_key" | "pending" | string;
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
};
