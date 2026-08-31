import { useEffect, useState, useSyncExternalStore } from "react";
import { Film } from "lucide-react";
import { cn } from "@/lib/utils";
import { mockConfigStore } from "@/lib/mock/mock-config";
import { recordingsRepository } from "@/lib/repositories";

/**
 * Thumbnail cua mot ban ghi.
 *
 * Vi sao truoc day khong hien: src tro thang vao
 * `GET /api/v1/recordings/{id}/thumbnail`, ma endpoint nay yeu cau header
 * `Authorization: Bearer <api key>`. The <img> cua trinh duyet khong bao gio
 * gui header do -> 401 -> onError -> placeholder. Ban FE cu hien duoc vi no
 * dung URL /media/... da ky san.
 *
 * Cach lam dung: goi endpoint voi `?redirect=false` qua api client (co Bearer),
 * nhan lai {"url": "/media/...?exp=&sig="} la link cong khai da ky, roi moi
 * dat vao <img src>. Repository cache lai theo id.
 */
export function RecordingThumb({
  recordingId,
  thumbnailKey,
  className,
  label = "no thumbnail",
}: {
  recordingId: string;
  thumbnailKey: string | null | undefined;
  className?: string;
  label?: string;
}) {
  const mock = useSyncExternalStore(
    mockConfigStore.subscribe,
    mockConfigStore.getSnapshot,
    mockConfigStore.getServerSnapshot,
  );
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  const canLoad = !!thumbnailKey && !mock.enabled;

  useEffect(() => {
    let cancelled = false;
    setFailed(false);
    setSrc(null);
    if (!canLoad) return;

    void recordingsRepository.thumbnailUrl(recordingId).then((url) => {
      if (cancelled) return;
      if (url) setSrc(url);
      else setFailed(true);
    });

    return () => {
      cancelled = true;
    };
  }, [recordingId, canLoad]);

  if (canLoad && src && !failed) {
    return (
      <img
        src={src}
        alt=""
        loading="lazy"
        decoding="async"
        referrerPolicy="no-referrer"
        onError={() => {
          // Chu ky co the het han -> bo cache va thu lai mot lan.
          recordingsRepository.forgetThumbnail(recordingId);
          setFailed(true);
        }}
        className={cn("h-full w-full object-cover", className)}
      />
    );
  }

  return (
    <div
      className={cn(
        "flex h-full w-full flex-col items-center justify-center gap-1 bg-surface-2 text-muted-foreground",
        className,
      )}
      title={
        thumbnailKey
          ? mock.enabled
            ? "thumbnail có trên backend — hiển thị khi tắt mock"
            : failed
              ? "không lấy được URL ký cho thumbnail"
              : "đang tải thumbnail…"
          : "thumbnail_key = null"
      }
    >
      {canLoad && !failed ? (
        <div className="h-4 w-4 animate-pulse rounded-sm bg-muted-foreground/30" />
      ) : (
        <Film className="h-4 w-4 opacity-60" />
      )}
      <span className="font-mono text-[9px] uppercase tracking-wider">
        {thumbnailKey ? (mock.enabled ? "mock" : failed ? label : "loading") : label}
      </span>
    </div>
  );
}
