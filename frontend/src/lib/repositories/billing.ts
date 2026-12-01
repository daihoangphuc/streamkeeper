import { apiRequest } from "@/lib/api-client";

export type BillingPlanId = "free" | "pro" | "studio";
export type PaidPlanId = "pro" | "studio";
export type BillingCycle = "monthly" | "quarterly" | "yearly";

export interface BillingPlanDto {
  id: BillingPlanId;
  max_targets: number;
  can_export_mp4: boolean;
  prices_usd_cents: Record<BillingCycle, number>;
  prices_vnd: Record<BillingCycle, number>;
  cycle_days: Record<BillingCycle, number>;
}

export interface BillingPlansResponse {
  currency: string;
  primary_provider: string;
  polar_configured: boolean;
  polar_sandbox?: boolean;
  vietqr_configured?: boolean;
  order_ttl_seconds?: number;
  supported_providers?: string[];
  bank_name: string | null;
  bank_account_masked: string | null;
  plans: BillingPlanDto[];
}

export interface PaymentOrderDto {
  id: string;
  order_code: string;
  user_id: string;
  plan_tier: PaidPlanId | string;
  billing_cycle: BillingCycle;
  amount_cents: number;
  amount_vnd: number;
  currency: string;
  duration_days: number;
  status: "pending" | "paid" | "expired" | "cancelled" | "refunded";
  provider: string;
  provider_tx_id: string | null;
  note: string | null;
  paid_at: string | null;
  expires_at: string;
  created_at: string;
  transfer_memo: string;
  qr_url: string | null;
  checkout_url: string | null;
  bank_name: string | null;
  bank_account: string | null;
  bank_account_name: string | null;
}

export interface BillingPortalResponse {
  portal_url: string;
}

export async function getBillingPlans(signal?: AbortSignal): Promise<BillingPlansResponse> {
  const res = await apiRequest<BillingPlansResponse>("/api/v1/billing/plans", {
    skipAuth: true,
    signal,
  });
  return res.data;
}

export async function createBillingOrder(payload: {
  plan_tier: PaidPlanId;
  billing_cycle: BillingCycle;
  provider?: string;
}): Promise<PaymentOrderDto> {
  const res = await apiRequest<PaymentOrderDto>("/api/v1/billing/orders", {
    method: "POST",
    body: {
      provider: "polar",
      ...payload,
    },
  });
  return res.data;
}

export async function getBillingOrder(
  orderCode: string,
  signal?: AbortSignal,
): Promise<PaymentOrderDto> {
  const res = await apiRequest<PaymentOrderDto>(
    `/api/v1/billing/orders/${encodeURIComponent(orderCode)}`,
    { signal },
  );
  return res.data;
}

export async function listMyBillingOrders(signal?: AbortSignal): Promise<PaymentOrderDto[]> {
  const res = await apiRequest<PaymentOrderDto[]>("/api/v1/billing/orders/me", { signal });
  return res.data;
}

export async function cancelBillingOrder(orderCode: string): Promise<PaymentOrderDto> {
  const res = await apiRequest<PaymentOrderDto>(
    `/api/v1/billing/orders/${encodeURIComponent(orderCode)}/cancel`,
    { method: "POST" },
  );
  return res.data;
}

export async function createBillingPortalSession(): Promise<BillingPortalResponse> {
  const res = await apiRequest<BillingPortalResponse>("/api/v1/billing/portal", {
    method: "POST",
  });
  return res.data;
}
