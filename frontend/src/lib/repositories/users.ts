import { api } from "@/lib/api-client";

export interface UserAdminItem {
  id: string;
  email: string;
  name: string | null;
  picture: string | null;
  role: string;
  auth_subject: string | null;
  is_linked_auth0: boolean;
  telegram_chat_id: string | null;
  created_at: string;
  targets_count: number;
  recordings_count: number;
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
  telegram_chat_id?: string | null;
}

export interface UserUpdateIn {
  name?: string | null;
  role?: string | null;
  telegram_chat_id?: string | null;
}

export const usersRepository = {
  async list(params?: {
    page?: number;
    page_size?: number;
    q?: string;
    role?: string;
  }): Promise<UserListResponse> {
    const searchParams: Record<string, string | number> = {};
    if (params?.page) searchParams.page = params.page;
    if (params?.page_size) searchParams.page_size = params.page_size;
    if (params?.q) searchParams.q = params.q;
    if (params?.role) searchParams.role = params.role;

    return (await api.get<UserListResponse>("/api/v1/users", { params: searchParams })).data;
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

  async delete(id: string): Promise<{ ok: boolean; message: string }> {
    return (await api.delete<{ ok: boolean; message: string }>(`/api/v1/users/${id}`)).data;
  },
};
