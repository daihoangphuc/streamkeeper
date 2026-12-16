import { memo, useEffect, useState } from "react";
import { cn } from "@/lib/utils";

/**
 * Avatar cho target.
 *
 * Trước đây mọi nơi đều vẽ hai chữ cái vì `TargetOut` không có `avatar_url`
 * — không phải vì backend không có dữ liệu, mà vì schema không trả ra.
 * Backend giờ trả `avatar_url`/`display_name` (cùng nguồn với /discovery),
 * nên component này dùng ảnh thật và chỉ rơi về monogram khi ảnh hỏng.
 *
 * `referrerPolicy="no-referrer"`: CDN của TikTok trả 403 cho một số referrer.
 */
export const TargetAvatar = memo(function TargetAvatar({
  username,
  displayName,
  avatarUrl,
  live = false,
  size = 36,
  className,
}: {
  username: string;
  displayName?: string | null;
  avatarUrl?: string | null;
  live?: boolean;
  size?: number;
  className?: string;
}) {
  const [failed, setFailed] = useState(false);

  // Đổi target (hoặc avatar mới sau refresh-profile) thì thử tải lại.
  useEffect(() => setFailed(false), [avatarUrl]);

  const monogram = (displayName || username || "?").replace(/^@/, "").slice(0, 2);
  const safeAvatarUrl =
    avatarUrl &&
    (avatarUrl.startsWith("https://") || (avatarUrl.startsWith("/") && !avatarUrl.startsWith("//")))
      ? avatarUrl
      : null;
  const showImage = !!safeAvatarUrl && !failed;

  return (
    <div className={cn("relative shrink-0", className)} style={{ width: size, height: size }}>
      {showImage ? (
        <img
          src={safeAvatarUrl as string}
          alt={`@${username}`}
          width={size}
          height={size}
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          onError={() => setFailed(true)}
          className="h-full w-full rounded-full border border-border object-cover"
        />
      ) : (
        <div className="grid h-full w-full place-items-center rounded-full border border-border bg-surface-2 font-mono uppercase text-muted-foreground">
          <span style={{ fontSize: Math.max(9, Math.round(size / 3.2)) }}>{monogram}</span>
        </div>
      )}
      {live ? (
        <span
          aria-hidden="true"
          className="pulse-live absolute -bottom-0.5 -end-0.5 h-2.5 w-2.5 rounded-full border-2 border-surface bg-live text-live"
        />
      ) : null}
    </div>
  );
});
