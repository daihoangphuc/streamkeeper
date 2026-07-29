import { useState } from "react";
import { useSyncExternalStore } from "react";
import { Film } from "lucide-react";
import { cn } from "@/lib/utils";
import { mockConfigStore } from "@/lib/mock/mock-config";
import { recordingsRepository } from "@/lib/repositories";

/**
 * Recording thumbnail.
 *
 * `GET /api/v1/recordings/{id}/thumbnail` is loaded directly by the browser via
 * <img>, which bypasses the mock transport entirely. While mocks are on there
 * is no backend to answer, so we render the placeholder immediately instead of
 * firing a request that is guaranteed to fail and spam the console.
 */
export function RecordingThumb({
  recordingId,
  thumbnailKey,
  className,
  label = "no thumbnail",
}: {
  recordingId: string;
  thumbnailKey: string | null;
  className?: string;
  label?: string;
}) {
  const mock = useSyncExternalStore(
    mockConfigStore.subscribe,
    mockConfigStore.getSnapshot,
    mockConfigStore.getServerSnapshot,
  );
  const [failed, setFailed] = useState(false);

  const showImage = !!thumbnailKey && !mock.enabled && !failed;

  if (showImage) {
    return (
      <img
        src={recordingsRepository.urls.thumbnail(recordingId)}
        alt=""
        loading="lazy"
        onError={() => setFailed(true)}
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
        thumbnailKey ? "thumbnail có trên backend — hiển thị khi tắt mock" : "thumbnail_key = null"
      }
    >
      <Film className="h-4 w-4 opacity-60" />
      <span className="font-mono text-[9px] uppercase tracking-wider">
        {thumbnailKey ? (mock.enabled ? "mock" : label) : label}
      </span>
    </div>
  );
}
