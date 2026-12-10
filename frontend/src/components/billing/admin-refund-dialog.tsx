import { AlertTriangle, Ban, Loader2 } from "lucide-react";
import { useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { AdminRefundPayload, RefundReason } from "@/lib/repositories/billing";

export interface AdminRefundTarget {
  userEmail: string;
  orderCode?: string | null;
  planTier?: string;
  amountLabel?: string | null;
  hasPaidOrder: boolean;
}

export function AdminRefundDialog({
  target,
  open,
  onOpenChange,
  lang,
  loading,
  onSubmit,
}: {
  target: AdminRefundTarget | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  lang: string;
  loading: boolean;
  onSubmit: (payload: AdminRefundPayload) => void;
}) {
  const vi = lang === "vi";
  const [issueRefund, setIssueRefund] = useState(Boolean(target?.hasPaidOrder));
  const [cancelSub, setCancelSub] = useState(true);
  const [suspendUser, setSuspendUser] = useState(false);
  const [reason, setReason] = useState<RefundReason>("fraudulent");
  const [comment, setComment] = useState("");

  useEffect(() => {
    setIssueRefund(Boolean(target?.hasPaidOrder));
    setCancelSub(true);
    setSuspendUser(false);
    setReason("fraudulent");
    setComment("");
  }, [target, open]);

  if (!target) return null;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    onSubmit({
      issue_gateway_refund: target.hasPaidOrder && issueRefund,
      cancel_subscription: cancelSub,
      suspend_user: suspendUser,
      reason,
      comment: comment.trim() ? comment.trim() : null,
    });
  };

  return (
    <Dialog open={open} onOpenChange={(next) => (loading ? null : onOpenChange(next))}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Ban className="h-5 w-5 text-destructive" aria-hidden="true" />
            {vi ? "Thu hồi gói & Hoàn tiền Polar" : "Revoke Plan & Refund Order"}
          </DialogTitle>
          <DialogDescription>
            {vi
              ? `Áp dụng cho ${target.userEmail}${target.orderCode ? ` · Đơn ${target.orderCode}` : ""}${target.amountLabel ? ` (${target.amountLabel})` : ""}.`
              : `Target: ${target.userEmail}${target.orderCode ? ` · Order ${target.orderCode}` : ""}${target.amountLabel ? ` (${target.amountLabel})` : ""}.`}
          </DialogDescription>
        </DialogHeader>

        <form noValidate onSubmit={handleSubmit} className="space-y-4 py-2">
          <div className="space-y-3 rounded-md border border-border bg-surface-2/40 p-3 text-xs">
            {target.hasPaidOrder ? (
              <label className="flex cursor-pointer items-start gap-2.5">
                <Checkbox
                  checked={issueRefund}
                  onCheckedChange={(v) => setIssueRefund(Boolean(v))}
                  disabled={loading}
                />
                <span className="leading-snug">
                  <span className="block font-semibold text-foreground">
                    {vi ? "Hoàn tiền qua Polar.sh (Refund)" : "Issue Polar.sh gateway refund"}
                  </span>
                  <span className="text-muted-foreground">
                    {vi
                      ? "Gọi API hoàn tiền về thẻ khách hàng (cần quyền refunds:write trên Polar Token)."
                      : "Calls Polar refund API back to customer's payment method (requires refunds:write)."}
                  </span>
                </span>
              </label>
            ) : null}

            <label className="flex cursor-pointer items-start gap-2.5">
              <Checkbox
                checked={cancelSub}
                onCheckedChange={(v) => setCancelSub(Boolean(v))}
                disabled={loading}
              />
              <span className="leading-snug">
                <span className="block font-semibold text-foreground">
                  {vi
                    ? "Huỷ gói định kỳ trên Polar (ngừng gia hạn)"
                    : "Cancel recurring subscription on Polar"}
                </span>
                <span className="text-muted-foreground">
                  {vi
                    ? "Hủy ngay subscription để kỳ sau không tự động thu tiền (cần subscriptions:write)."
                    : "Immediately revokes active recurring billing on Polar (requires subscriptions:write)."}
                </span>
              </span>
            </label>

            <label className="flex cursor-pointer items-start gap-2.5">
              <Checkbox
                checked={suspendUser}
                onCheckedChange={(v) => setSuspendUser(Boolean(v))}
                disabled={loading}
              />
              <span className="leading-snug">
                <span className="block font-semibold text-destructive">
                  {vi
                    ? "Tạm khóa tài khoản vi phạm (Suspend)"
                    : "Suspend account for policy violation"}
                </span>
                <span className="text-muted-foreground">
                  {vi
                    ? "Tạm dừng toàn bộ kênh đang theo dõi và chặn thêm kênh/thanh toán/tải video mới."
                    : "Pauses all watched channels and blocks new mutations, checkouts, and downloads."}
                </span>
              </span>
            </label>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="refund-reason">{vi ? "Lý do xử lý" : "Reason"}</Label>
            <Select
              value={reason}
              onValueChange={(v) => setReason(v as RefundReason)}
              disabled={loading}
            >
              <SelectTrigger id="refund-reason">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="fraudulent">
                  {vi ? "Vi phạm / Gian lận (Fraudulent)" : "Fraudulent / Policy violation"}
                </SelectItem>
                <SelectItem value="customer_request">
                  {vi ? "Khách yêu cầu hoàn tiền (Customer request)" : "Customer request"}
                </SelectItem>
                <SelectItem value="duplicate">
                  {vi ? "Thanh toán trùng lặp (Duplicate)" : "Duplicate payment"}
                </SelectItem>
                <SelectItem value="service_disruption">
                  {vi ? "Sự cố dịch vụ (Service disruption)" : "Service disruption"}
                </SelectItem>
                <SelectItem value="satisfaction_guarantee">
                  {vi ? "Cam kết hài lòng (Satisfaction guarantee)" : "Satisfaction guarantee"}
                </SelectItem>
                <SelectItem value="other">{vi ? "Lý do khác (Other)" : "Other"}</SelectItem>
              </SelectContent>
            </Select>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="refund-comment">
              {vi ? "Ghi chú nội bộ / Audit log (tuỳ chọn)" : "Audit note (optional)"}
            </Label>
            <Input
              id="refund-comment"
              placeholder={
                vi
                  ? "VD: Phát hiện lạm dụng hệ thống / spam kênh…"
                  : "e.g. Detected automated abuse / ToS violation…"
              }
              value={comment}
              onChange={(e) => setComment(e.target.value)}
              disabled={loading}
            />
          </div>

          <div className="flex items-start gap-2 rounded-md border border-warn/35 bg-warn/10 p-3 text-xs text-warn">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <span>
              {vi
                ? "Tài khoản sẽ hạ về Free ngay lập tức và hệ thống tự động tạm dừng mọi kênh vượt quá hạn mức gói mới (hoặc toàn bộ kênh nếu bật Tạm khóa)."
                : "Account immediately reverts to Free and excess active channels above the new cap (or all channels if suspended) are paused automatically."}
            </span>
          </div>

          <DialogFooter className="pt-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
              disabled={loading}
            >
              {vi ? "Đóng" : "Cancel"}
            </Button>
            <Button type="submit" variant="destructive" disabled={loading}>
              {loading && <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />}
              {target.hasPaidOrder && issueRefund
                ? vi
                  ? "Xác nhận hoàn tiền & thu hồi"
                  : "Confirm Refund & Revoke"
                : vi
                  ? "Xác nhận thu hồi gói"
                  : "Confirm Revoke"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
