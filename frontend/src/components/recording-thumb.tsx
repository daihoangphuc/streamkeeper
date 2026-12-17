import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Film } from "lucide-react";
import { cn } from "@/lib/utils";
import { useT } from "@/lib/i18n";
import { recordingsRepository } from "@/lib/repositories/recordings";
import { apiUrl } from "@/lib/api-client";

function stableImagePath(url: string | null): string | null {
  if (!url) return null;
  const stripped = url.split(/[?#]/, 1)[0];
  return stripped || null;
}

/**
 * Thumbnail của một bản ghi với lazy loading, shimmer placeholder và cache URL ký.
 *
 * Khi danh sách refetch nền và backend trả lại presigned URL mới cho CÙNG
 * thumbnail path, giữ nguyên ảnh đã tải thay vì reset về opacity-0/shimmer để
 * không bị nháy từng thẻ khi có SSE / cập nhật nền.
 */
export const RecordingThumb = memo(function RecordingThumb({
  recordingId,
  thumbnailKey,
  thumbnailUrl,
  className,
  label,
  eager = false,
  highPriority = false,
}: {
  recordingId: string;
  thumbnailKey: string | null | undefined;
  thumbnailUrl?: string | null;
  className?: string;
  label?: string;
  eager?: boolean;
  highPriority?: boolean;
}) {
  const tr = useT();
  const resolvedLabel = label !== undefined ? label : tr("thumb.noPreview");
  const initialSrc = thumbnailUrl ? apiUrl(thumbnailUrl) : null;
  const imgRef = useRef<HTMLImageElement | null>(null);
  const loadedIdentityRef = useRef<string | null>(null);
  const [src, setSrc] = useState<string | null>(initialSrc);
  const [isLoaded, setIsLoaded] = useState(false);
  const [failed, setFailed] = useState(false);

  const canLoad = Boolean(thumbnailUrl || thumbnailKey);

  useLayoutEffect(() => {
    const img = imgRef.current;
    const identity = src ? `${recordingId}|${stableImagePath(src) ?? src}` : null;
    if (src && img?.complete && img.naturalWidth > 0) {
      loadedIdentityRef.current = identity;
      setIsLoaded(true);
    } else if (identity && loadedIdentityRef.current === identity) {
      setIsLoaded(true);
    } else {
      setIsLoaded(false);
    }
  }, [recordingId, src]);

  useEffect(() => {
    let cancelled = false;

    if (!canLoad) {
      loadedIdentityRef.current = null;
      setFailed(false);
      setSrc(null);
      setIsLoaded(false);
      return;
    }

    if (thumbnailUrl) {
      const nextUrl = apiUrl(thumbnailUrl);
      const nextIdentity = `${recordingId}|${stableImagePath(nextUrl) ?? nextUrl}`;
      // Same recording + same base image path already rendered cleanly:
      // ignore signed query-string rotation so the thumbnail never flashes.
      if (loadedIdentityRef.current === nextIdentity && !failed) {
        return;
      }
      setFailed(false);
      setSrc((prev) => (prev === nextUrl ? prev : nextUrl));
      return;
    }

    setFailed(false);
    void recordingsRepository.thumbnailUrl(recordingId).then((url) => {
      if (cancelled) return;
      if (url) {
        const nextIdentity = `${recordingId}|${stableImagePath(url) ?? url}`;
        if (loadedIdentityRef.current === nextIdentity) return;
        setSrc((prev) => (prev === url ? prev : url));
      } else {
        setFailed(true);
      }
    });

    return () => {
      cancelled = true;
    };
  }, [recordingId, canLoad, thumbnailUrl, failed]);

  return (
    <div
      className={cn(
        "relative flex h-full w-full items-center justify-center overflow-hidden bg-surface-2",
        className,
      )}
    >
      {eager && canLoad && !isLoaded && !failed ? (
        <div className="sk-shimmer absolute inset-0" />
      ) : null}

      {canLoad && src && !failed ? (
        <img
          ref={imgRef}
          src={src}
          alt=""
          width={640}
          height={360}
          loading={eager ? "eager" : "lazy"}
          fetchPriority={highPriority ? "high" : undefined}
          decoding="async"
          draggable={false}
          referrerPolicy="no-referrer"
          onLoad={() => {
            loadedIdentityRef.current = `${recordingId}|${stableImagePath(src) ?? src}`;
            setIsLoaded(true);
          }}
          onError={() => {
            loadedIdentityRef.current = null;
            recordingsRepository.forgetThumbnail(recordingId);
            setFailed(true);
          }}
          className={cn(
            "h-full w-full object-cover transition-opacity duration-200",
            isLoaded ? "opacity-100" : "opacity-0",
          )}
        />
      ) : null}

      {!canLoad || failed ? (
        <div
          className="flex h-full w-full flex-col items-center justify-center gap-1 text-muted-foreground"
          title={
            canLoad
              ? failed
                ? tr("thumb.loadFailed")
                : tr("thumb.loading")
              : tr("thumb.noPreviewAvailable")
          }
        >
          <Film className="h-4 w-4 opacity-60" aria-hidden="true" />
          {resolvedLabel ? (
            <span className="font-mono text-[10px] text-muted-foreground">
              {canLoad ? (failed ? resolvedLabel : tr("common.loading")) : resolvedLabel}
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
});
