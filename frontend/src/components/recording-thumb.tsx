import { useEffect, useState, useSyncExternalStore } from "react";
import { Film } from "lucide-react";
import { cn } from "@/lib/utils";
import { mockConfigStore } from "@/lib/mock/mock-config";
import { recordingsRepository } from "@/lib/repositories";
import { apiUrl } from "@/lib/api-client";

/**
 * Thumbnail của một bản ghi với kỹ thuật tối ưu hóa hiện đại:
 * 1. Zero-delay: Nếu backend đã trả sẵn `thumbnailUrl`, nạp trực tiếp vào <img> không cần chờ API.
 * 2. Skeleton Shimmer Placeholder: Hiển thị hiệu ứng shimmer mượt mà khi ảnh đang nạp.
 * 3. Lazy loading & decoding="async": Trình duyệt chỉ nạp các thumbnail trong viewport, không nghẽn mạng.
 * 4. Fallback tự động qua repository nếu URL ký hết hạn.
 */
export function RecordingThumb({
  recordingId,
  thumbnailKey,
  thumbnailUrl,
  className,
  label = "no thumbnail",
  eager = false,
}: {
  recordingId: string;
  thumbnailKey: string | null | undefined;
  thumbnailUrl?: string | null;
  className?: string;
  label?: string;
  /** true cho 6 card dau viewport: eager + high priority de co hinh ngay (LCP). */
  eager?: boolean;
}) {
  const mock = useSyncExternalStore(
    mockConfigStore.subscribe,
    mockConfigStore.getSnapshot,
    mockConfigStore.getServerSnapshot,
  );

  const initialSrc = thumbnailUrl ? apiUrl(thumbnailUrl) : null;
  const [src, setSrc] = useState<string | null>(initialSrc);
  const [isLoaded, setIsLoaded] = useState(false);
  const [failed, setFailed] = useState(false);

  const canLoad = !!thumbnailKey && !mock.enabled;

  useEffect(() => {
    let cancelled = false;
    setFailed(false);

    if (!canLoad) {
      setSrc(null);
      setIsLoaded(false);
      return;
    }

    // Nếu đã có thumbnailUrl trực tiếp từ API list, dùng ngay lập tức không cần fetch phụ
    if (thumbnailUrl) {
      const resolved = apiUrl(thumbnailUrl);
      setSrc(resolved);
      return;
    }

    // Fallback: Gọi repository lấy URL ký nếu recording chưa có sẵn link
    void recordingsRepository.thumbnailUrl(recordingId).then((url) => {
      if (cancelled) return;
      if (url) setSrc(url);
      else setFailed(true);
    });

    return () => {
      cancelled = true;
    };
  }, [recordingId, canLoad, thumbnailUrl]);

  return (
    <div
      className={cn(
        "relative flex h-full w-full items-center justify-center overflow-hidden bg-surface-2",
        className,
      )}
    >
      {/* 1. Hiệu ứng Skeleton Shimmer khi ảnh đang nạp */}
      {canLoad && !isLoaded && !failed && (
        <div className="absolute inset-0 animate-pulse bg-gradient-to-r from-muted/20 via-muted/40 to-muted/20" />
      )}

      {/* 2. Thẻ <img> chính thức với lazy loading và transition fade-in mượt mà */}
      {canLoad && src && !failed ? (
        <img
          src={src}
          alt=""
          loading={eager ? "eager" : "lazy"}
          fetchPriority={eager ? "high" : "low"}
          decoding="async"
          draggable={false}
          referrerPolicy="no-referrer"
          onLoad={() => setIsLoaded(true)}
          onError={() => {
            recordingsRepository.forgetThumbnail(recordingId);
            setFailed(true);
          }}
          className={cn(
            "h-full w-full object-cover transition-opacity duration-300",
            isLoaded ? "opacity-100" : "opacity-0",
          )}
        />
      ) : null}

      {/* 3. Placeholder khi không có thumbnail hoặc tải thất bại */}
      {(!canLoad || failed) && (
        <div
          className="flex h-full w-full flex-col items-center justify-center gap-1 text-muted-foreground"
          title={
            thumbnailKey
              ? mock.enabled
                ? "thumbnail có trên backend — hiển thị khi tắt mock"
                : failed
                  ? "không tải được thumbnail"
                  : "đang tải thumbnail…"
              : "thumbnail_key = null"
          }
        >
          <Film className="h-4 w-4 opacity-60" />
          <span className="font-mono text-[9px] uppercase tracking-wider">
            {thumbnailKey ? (mock.enabled ? "mock" : failed ? label : "loading") : label}
          </span>
        </div>
      )}
    </div>
  );
}
