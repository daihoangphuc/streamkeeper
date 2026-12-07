import { apiRequest } from "@/lib/api-client";

export type BillingPlanId = "free" | "pro" | "studio";
export type PaidPlanId = "pro" | "studio";
export type BillingCycle = "monthly" | "quarterly" | "yearly";

export interface BillingPlanDto {
  id: BillingPlanId;
  max_targets: number;
  can_export_mp4: boolean;
  is_trial?: boolean;
  trial_days?: number | null;
  prices_usd_cents: Record<BillingCycle, number>;
  prices_vnd: Record<BillingCycle, number>;
  cycle_days: Record<BillingCycle, number>;
}

export interface BillingPlansResponse {
  billing_mode?: "hidden" | "beta" | "enabled" | string;
  billing_enabled?: boolean;
  currency: string;
  primary_provider: string;
  trial_days?: number;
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

export type RefundReason =
  | "fraudulent"
  | "customer_request"
  | "duplicate"
  | "service_disruption"
  | "satisfaction_guarantee"
  | "other";

export interface AdminRefundPayload {
  issue_gateway_refund: boolean;
  cancel_subscription: boolean;
  suspend_user: boolean;
  reason: RefundReason;
  comment?: string | null;
}

export interface AdminRevokeActionResponse {
  ok: boolean;
  user_id: string;
  order_code: string | null;
  refunded: boolean;
  refund_id: string | null;
  subscription_cancelled: boolean;
  user_suspended: boolean;
  paused_targets_count: number;
  message: string;
}

export interface AdminBillingUsersSummary {
  total_users: number;
  admin_users: number;
  free_users: number;
  expired_users?: number;
  pro_users: number;
  studio_users: number;
  suspended_users: number;
  flagged_users: number;
}

export interface AdminBillingOrderDto {
  id: string;
  order_code: string;
  user_id: string;
  user_email: string;
  user_name: string | null;
  user_plan_tier: string;
  user_is_suspended: boolean;
  plan_tier: string;
  billing_cycle: string;
  amount_cents: number;
  amount_vnd: number;
  currency: string;
  duration_days: number;
  status: string;
  provider: string;
  provider_tx_id: string | null;
  polar_subscription_id: string | null;
  note: string | null;
  paid_at: string | null;
  refunded_at: string | null;
  refund_reason: string | null;
  created_at: string;
  risk_flags: string[];
}

export interface AdminBillingSummaryResponse {
  currency: string;
  net_revenue_usd_cents: number;
  gross_revenue_usd_cents: number;
  refunded_usd_cents: number;
  revenue_30d_usd_cents: number;
  mrr_estimate_usd_cents: number;
  paid_orders_count: number;
  pending_orders_count: number;
  refunded_orders_count: number;
  cancelled_orders_count: number;
  users: AdminBillingUsersSummary;
  recent_orders: AdminBillingOrderDto[];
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

export async function getAdminBillingSummary(
  signal?: AbortSignal,
): Promise<AdminBillingSummaryResponse> {
  const res = await apiRequest<AdminBillingSummaryResponse>("/api/v1/billing/admin/summary", {
    signal,
  });
  return res.data;
}

export async function refundAdminBillingOrder(
  orderCode: string,
  payload: AdminRefundPayload,
): Promise<AdminRevokeActionResponse> {
  const res = await apiRequest<AdminRevokeActionResponse>(
    `/api/v1/billing/orders/${encodeURIComponent(orderCode)}/refund`,
    {
      method: "POST",
      body: payload,
    },
  );
  return res.data;
}

export async function revokeUserSubscription(
  userId: string,
  payload: AdminRefundPayload,
): Promise<AdminRevokeActionResponse> {
  const res = await apiRequest<AdminRevokeActionResponse>(
    `/api/v1/billing/users/${encodeURIComponent(userId)}/revoke`,
    {
      method: "POST",
      body: payload,
    },
  );
  return res.data;
}
