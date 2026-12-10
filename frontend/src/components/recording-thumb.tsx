import { useEffect, useRef, useState } from "react";
import { Film } from "lucide-react";
import { cn } from "@/lib/utils";
import { useT } from "@/lib/i18n";
import { recordingsRepository } from "@/lib/repositories/recordings";
import { apiUrl } from "@/lib/api-client";

/**
 * Thumbnail của một bản ghi với lazy loading, shimmer placeholder và cache URL ký.
 */
export function RecordingThumb({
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
  const [src, setSrc] = useState<string | null>(initialSrc);
  const [isLoaded, setIsLoaded] = useState(false);
  const [failed, setFailed] = useState(false);

  const canLoad = Boolean(thumbnailUrl || thumbnailKey);

  useEffect(() => {
    const img = imgRef.current;
    if (src && img?.complete && img.naturalWidth > 0) {
      setIsLoaded(true);
    } else {
      setIsLoaded(false);
    }
  }, [src]);

  useEffect(() => {
    let cancelled = false;
    setFailed(false);

    if (!canLoad) {
      setSrc(null);
      setIsLoaded(false);
      return;
    }

    if (thumbnailUrl) {
      setSrc(apiUrl(thumbnailUrl));
      return;
    }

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
      {canLoad && !isLoaded && !failed ? <div className="sk-shimmer absolute inset-0" /> : null}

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
}
