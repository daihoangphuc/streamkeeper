import type { Lang } from "@/lib/i18n";

export type PlaybackSource = { url: string; format: string };

export type HoverPreview = { time: number; xPct: number };

export type RecordingPlayerProps = {
  recordingId: string;
  poster?: string | null;
  initialSource?: { url: string; format?: string } | null;
  initialSourcePending?: boolean;
  /** URL WebVTT storyboard (/recordings/{id}/storyboard.vtt). Co thi hover timeline hien preview. */
  storyboardUrl?: string | null;
  title?: string;
  artist?: string;
  isAdmin?: boolean;
  onDurationResolved?: (durationSeconds: number) => void;
  className?: string;
};

export function getPlayerLabels(lang: Lang) {
  if (lang === "en") {
    return {
      play: "Play video",
      pause: "Pause",
      playShort: "Play",
      replay: "Replay",
      mute: "Mute",
      unmute: "Unmute",
      mutedFeedback: "Muted",
      unmutedFeedback: "Unmuted",
      volume: "Volume",
      speed: "Playback speed",
      speedDefault: "Speed",
      pipEnter: "Picture in Picture (I)",
      pipExit: "Exit Picture in Picture",
      fullscreenEnter: "Fullscreen",
      fullscreenExit: "Exit fullscreen",
      fetchingUrl: "Loading video…",
      audioOnlyBanner: "Audio-only segment (broadcast disabled video)",
      audioOnlyBadge: "Audio only",
      audioOnlyTitle: "Audio-only segment",
      timelineAria: "Video timeline",
      resumeFrom: "Resume from",
      watchFromStart: "Start over",
      dismissResume: "Dismiss resume prompt",
      retry: "Retry",
      retrying: "Retrying…",
      skipFailedSegment: "Skip failed segment",
      seekUnit5: "seek 5s",
      seekUnit10: "seek 10s",
      jumpPct: "jump %",
      playPauseKey: "play/pause",
      volumeKey: "volume",
      fullscreenKey: "fullscreen",
      muteKey: "mute",
      bufferTitle: "Buffered video percentage",
      ttffTitle: "Time-to-First-Frame from player open or Play click to first rendered frame",
      speedBoost2x: "2× speed",
    };
  }
  return {
    play: "Phát video",
    pause: "Tạm dừng",
    playShort: "Phát",
    replay: "Phát lại",
    mute: "Tắt tiếng",
    unmute: "Bật âm thanh",
    mutedFeedback: "Tắt tiếng",
    unmutedFeedback: "Bật tiếng",
    volume: "Âm lượng",
    speed: "Tốc độ phát",
    speedDefault: "Tốc độ",
    pipEnter: "Hình trong hình (I)",
    pipExit: "Thoát Hình trong hình",
    fullscreenEnter: "Toàn màn hình",
    fullscreenExit: "Thoát toàn màn hình",
    fetchingUrl: "Đang tải video…",
    audioOnlyBanner: "Đoạn này chỉ có âm thanh (nguồn live tắt hình)",
    audioOnlyBadge: "Chỉ âm thanh",
    audioOnlyTitle: "Đoạn chỉ có âm thanh",
    timelineAria: "Thanh thời lượng video",
    resumeFrom: "Tiếp tục từ",
    watchFromStart: "Xem từ đầu",
    dismissResume: "Đóng gợi ý",
    retry: "Thử lại",
    retrying: "Đang thử…",
    skipFailedSegment: "Bỏ qua đoạn lỗi",
    seekUnit5: "tua 5s",
    seekUnit10: "tua 10s",
    jumpPct: "nhảy %",
    playPauseKey: "dừng/phát",
    volumeKey: "âm lượng",
    fullscreenKey: "toàn màn hình",
    muteKey: "tắt tiếng",
    bufferTitle: "Phần trăm video đã đệm vào buffer",
    ttffTitle: "Time-to-First-Frame: từ lúc mở player hoặc bấm Phát đến frame đầu tiên",
    speedBoost2x: "Tốc độ 2×",
  };
}

export type PlayerLabels = ReturnType<typeof getPlayerLabels>;
