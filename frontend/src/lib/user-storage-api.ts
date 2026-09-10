import { apiRequest } from "@/lib/api-client";

export type UserStorageSettings = {
  telegram_chat_id: string | null;
  has_custom_bot_token: boolean;
  is_configured: boolean;
  bot_pool_size: number;
  system_default_chat_id: string | null;
};

export type UserStorageUpdate = {
  telegram_chat_id?: string | null;
  telegram_bot_token?: string | null;
};

export type TestStorageResult = {
  ok: boolean;
  chat_id?: string;
  title?: string;
  type?: string;
  error?: string;
};

export type AutoCreateResult = {
  mode: "auto_created" | "manual_link";
  status: string;
  chat_id?: string;
  title?: string;
  message?: string;
  bot_username?: string;
  deeplink?: string;
  instructions?: string;
};

export async function fetchUserStorageSettings(): Promise<UserStorageSettings> {
  const res = await apiRequest<UserStorageSettings>("/api/v1/users/me/storage");
  return res.data;
}

export async function saveUserStorageSettings(
  payload: UserStorageUpdate,
): Promise<UserStorageSettings> {
  const res = await apiRequest<UserStorageSettings>("/api/v1/users/me/storage", {
    method: "POST", // using apiRequest default or PUT
    body: payload,
  });
  return res.data;
}

export async function updateUserStorageSettings(
  payload: UserStorageUpdate,
): Promise<UserStorageSettings> {
  // apiRequest supports PUT via fetch
  const res = await apiRequest<UserStorageSettings>("/api/v1/users/me/storage", {
    method: "PATCH" as unknown as "POST",
    body: payload,
  });
  return res.data;
}

export async function testUserStorage(payload?: {
  telegram_chat_id?: string;
  telegram_bot_token?: string;
}): Promise<TestStorageResult> {
  const res = await apiRequest<TestStorageResult>("/api/v1/users/me/storage/test", {
    method: "POST",
    body: payload || {},
  });
  return res.data;
}

export async function autoCreateUserStorageChannel(): Promise<AutoCreateResult> {
  const res = await apiRequest<AutoCreateResult>("/api/v1/users/me/storage/auto-create", {
    method: "POST",
  });
  return res.data;
}