import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, Loader2, Send, Sparkles } from "lucide-react";
import { useState, type FormEvent } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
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
import { api, describeApiError } from "@/lib/api-client";
import { useLang } from "@/lib/i18n";
import { useCurrentUser } from "@/lib/use-current-user";

interface UserStorageSettings {
  telegram_chat_id: string | null;
  has_custom_bot_token: boolean;
  is_configured: boolean;
  bot_pool_size: number;
  system_default_chat_id: string | null;
}

const STORAGE_QUERY_KEY = ["user-storage-byos"] as const;

export function TelegramByosBanner() {
  const lang = useLang();
  const vi = lang === "vi";
  const queryClient = useQueryClient();
  const { isAdmin, planTier, isLoading: userLoading } = useCurrentUser();

  const shouldShowForUser = !userLoading && !isAdmin && planTier === "free";
  const [open, setOpen] = useState(false);
  const [chatId, setChatId] = useState("");
  const [botToken, setBotToken] = useState("");

  const storageQuery = useQuery({
    queryKey: STORAGE_QUERY_KEY,
    queryFn: async () => (await api.get<UserStorageSettings>("/api/v1/users/me/storage")).data,
    enabled: shouldShowForUser,
    staleTime: 60_000,
  });

  const saveMutation = useMutation({
    mutationFn: async () => {
      const payload: { telegram_chat_id: string | null; telegram_bot_token?: string | null } = {
        telegram_chat_id: chatId.trim() || null,
      };
      if (botToken.trim()) {
        payload.telegram_bot_token = botToken.trim();
      }
      return (await api.put<UserStorageSettings>("/api/v1/users/me/storage", payload)).data;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: STORAGE_QUERY_KEY });
      toast.success(
        vi ? "Đã lưu kênh Telegram lưu trữ cá nhân!" : "Saved personal Telegram storage!",
      );
      setOpen(false);
    },
    onError: (err) => toast.error(describeApiError(err).message),
  });

  const testMutation = useMutation({
    mutationFn: async () =>
      (
        await api.post<{ ok: boolean }>("/api/v1/users/me/storage/test", {
          telegram_chat_id: chatId.trim() || null,
          telegram_bot_token: botToken.trim() || null,
        })
      ).data,
    onSuccess: () => {
      toast.success(vi ? "Kết nối kênh Telegram thành công!" : "Telegram channel verified!");
    },
    onError: (err) => toast.error(describeApiError(err).message),
  });

  const autoCreateMutation = useMutation({
    mutationFn: async () =>
      (
        await api.post<{ status?: string; chat_id?: string; message?: string }>(
          "/api/v1/users/me/storage/auto-create",
        )
      ).data,
    onSuccess: (res) => {
      if (res.chat_id) {
        setChatId(res.chat_id);
        void queryClient.invalidateQueries({ queryKey: STORAGE_QUERY_KEY });
        toast.success(
          vi ? "Đã tự động tạo và liên kết kênh Telegram!" : "Auto-created Telegram channel!",
        );
      } else {
        toast.info(
          res.message ||
            (vi
              ? "Tạo kênh tự động chưa được bật — hãy nhập Telegram Chat ID thủ công."
              : "Auto-create unavailable — enter your Telegram Chat ID manually."),
        );
      }
    },
    onError: (err) => toast.error(describeApiError(err).message),
  });

  if (!shouldShowForUser || storageQuery.isPending || storageQuery.data?.is_configured) {
    return null;
  }

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!chatId.trim()) {
      toast.error(vi ? "Vui lòng nhập Telegram Chat ID." : "Please enter a Telegram Chat ID.");
      return;
    }
    saveMutation.mutate();
  }

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-warn/40 bg-warn/10 px-4 py-3 text-xs">
        <div className="flex items-start gap-2.5">
          <Send className="mt-0.5 h-4 w-4 shrink-0 text-warn" aria-hidden="true" />
          <div>
            <div className="font-semibold text-foreground">
              {vi
                ? "Liên kết kênh Telegram cá nhân (BYOS) cho gói Free"
                : "Link your personal Telegram storage channel (BYOS)"}
            </div>
            <p className="mt-0.5 text-muted-foreground">
              {vi
                ? "Lưu trực tiếp bản ghi vào kênh Telegram riêng của bạn (0đ, không giới hạn dung lượng)."
                : "Store recordings directly in your own private Telegram channel at zero storage cost."}
            </p>
          </div>
        </div>
        <Button type="button" size="xs" variant="outline" onClick={() => setOpen(true)}>
          {vi ? "Thiết lập ngay" : "Set up now"}
        </Button>
      </div>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Send className="h-4 w-4 text-primary" aria-hidden="true" />
              {vi ? "Lưu trữ Telegram cá nhân (BYOS)" : "Personal Telegram Storage (BYOS)"}
            </DialogTitle>
            <DialogDescription>
              {vi
                ? "Tạo một kênh Telegram riêng tư, thêm bot của StreamKeeper làm Admin rồi dán Chat ID (dạng -100xxxxxxxxxx) vào bên dưới."
                : "Create a private Telegram channel, add the StreamKeeper bot as admin, and paste its Chat ID (-100...) below."}
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={handleSubmit} className="space-y-4 py-1">
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor="byos-chat-id">Telegram Chat / Channel ID</Label>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={autoCreateMutation.isPending}
                  onClick={() => autoCreateMutation.mutate()}
                >
                  {autoCreateMutation.isPending ? (
                    <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                  ) : (
                    <Sparkles className="h-3 w-3" aria-hidden="true" />
                  )}
                  {vi ? "Tạo tự động" : "Auto-create"}
                </Button>
              </div>
              <Input
                id="byos-chat-id"
                placeholder="-1001234567890"
                value={chatId}
                onChange={(e) => setChatId(e.target.value)}
                className="font-mono"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="byos-bot-token">
                {vi ? "Bot Token riêng (Tuỳ chọn)" : "Custom Bot Token (Optional)"}
              </Label>
              <Input
                id="byos-bot-token"
                type="password"
                placeholder={vi ? "Để trống để dùng bot chung" : "Leave blank to use default bot"}
                value={botToken}
                onChange={(e) => setBotToken(e.target.value)}
                className="font-mono"
              />
            </div>

            <DialogFooter className="gap-2 pt-2">
              <Button
                type="button"
                variant="outline"
                disabled={testMutation.isPending || !chatId.trim()}
                onClick={() => testMutation.mutate()}
              >
                {testMutation.isPending ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                {vi ? "Kiểm tra" : "Test"}
              </Button>
              <Button type="submit" disabled={saveMutation.isPending || !chatId.trim()}>
                {saveMutation.isPending ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                ) : null}
                {vi ? "Lưu cấu hình" : "Save"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
