/**
 * i18n toi gian cho StreamKeeper console (khong dependency).
 *
 * LY DO TON TAI: toan bo UI truoc day tron EN/VI co dinh (vi du cung mot file
 * co "Live now" ben canh "Chưa có bản ghi nào."). Backend da co he t() voi
 * locales/, FE thi khong co he nao — module nay dung cung khai niem: mot dict
 * VI + EN, key don gian, doi ngon ngu ngay ma khong can reload.
 *
 * Cach dung:
 *   const t = useT();
 *   <Kpi label={t("overview.liveNow")} ... />
 *
 * Migration la dan gian: cac chuoi con lai duoc doi tu tung route sang
 * t("key"); truoc khi doi het, giu chuoi goc trong dict duoi cung key.
 */
import { useSyncExternalStore } from "react";

export type Lang = "vi" | "en";

const STORAGE_KEY = "streamkeeper.lang";

const listeners = new Set<() => void>();
let cached: Lang | null = null;
let hydrated = false;

function read(): Lang {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === "vi" || raw === "en") return raw;
  } catch {
    /* private mode */
  }
  return "vi"; // ngon ngu mac dinh cua nguoi dung chinh
}

export function getLang(): Lang {
  if (typeof window === "undefined") return "vi";
  if (!hydrated) {
    cached = read();
    hydrated = true;
  }
  return cached as Lang;
}

export function setLang(lang: Lang) {
  cached = lang;
  hydrated = true;
  try {
    localStorage.setItem(STORAGE_KEY, lang);
  } catch {
    /* keep in-memory */
  }
  listeners.forEach((l) => l());
}

function subscribe(cb: () => void) {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function useLang(): Lang {
  return useSyncExternalStore(subscribe, getLang, () => "vi");
}

export function useT(): (key: I18nKey) => string {
  const lang = useLang();
  return (key) => dict[lang][key] ?? dict.vi[key] ?? key;
}

/** Tim chuoi da co san o lang khac de migrate nhanh: t("key") hoac co dinh. */
export type I18nKey = keyof typeof dict.vi;

const dict = {
  vi: {
    "app.overview": "Tổng quan",
    "app.targets": "Targets",
    "app.recordings": "Bản ghi",
    "app.discovery": "Khám phá",
    "app.webhooks": "Webhooks",
    "app.settings": "Cài đặt",
    "app.login": "Đăng nhập",
    "overview.subtitle": "Tín hiệu live, phiên đang ghi và nhịp lưu trữ trong một màn hình.",
    "overview.addTarget": "Thêm target",
    "overview.liveNow": "Live bây giờ",
    "overview.liveNow.note": "trên {n} targets trong phạm vi hiển thị",
    "overview.recording": "Đang ghi",
    "overview.recording.note": "sessions đang ghi · có thể ít hơn live",
    "overview.archive": "Lưu trữ (trang này)",
    "overview.pausedTargets": "Targets tạm dừng",
    "overview.pausedTargets.note": "status = paused",
    "overview.trend.title": "Nhịp lưu trữ theo ngày",
    "overview.trend.byTarget": "Dung lượng theo target ({n} bản ghi gần nhất)",
    "overview.broadcastingNow": "Đang phát sóng",
    "overview.activeSessions": "Sessions đang hoạt động",
    "overview.eventStream": "Event stream",
    "overview.latestRecordings": "Bản ghi mới nhất",
    "overview.empty.live": "Không có tín hiệu live lúc này.",
    "overview.empty.sessions": "Không có phiên nào đang chạy.",
    "overview.empty.events": "Chưa có sự kiện nào.",
    "overview.empty.recordings": "Chưa có bản ghi nào.",
    "overview.noSession": "chưa có session",
    "common.loading": "Đang tải…",
    "common.error": "Không tải được dữ liệu",
    "common.retry": "Thử lại",
    "common.refresh": "Làm mới",
    "common.save": "Lưu",
    "common.clear": "Xoá",
    "common.cancel": "Huỷ",
    "common.search": "Tìm kiếm",
    "common.previous": "Trước",
    "common.next": "Sau",
    "common.allTargets": "Tất cả targets",
    "common.allRecordings": "Tất cả recordings",
    "common.addTarget": "Thêm target",
    "common.delete": "Xoá",
    "common.pause": "Tạm dừng",
    "common.resume": "Tiếp tục",
    "common.stop": "Dừng",
    "common.download": "Tải xuống",
    "common.export": "Xuất MP4",
    "common.filter": "Lọc",
    "common.target": "target",
    "common.targets": "targets",
    "page.settings.title": "Cài đặt",
    "page.settings.subtitle": "Tài khoản, lưu trữ và tùy chọn console",
    "page.system.title": "Hệ thống",
    "page.system.subtitle": "CPU, RAM, cấu hình và log realtime",
    "page.settings.apiTitle": "Bảo mật & Xác thực",
    "page.settings.mockTitle": "Mock API",
    "page.settings.runtimeTitle": "Runtime configuration (chỉ đọc)",
    "page.settings.runtimeHint":
      "Storage backend, chat lượng mặc định, chu kỳ kiểm tra, ngôn ngữ và thông báo được cấu hình bằng biến môi trường của backend, không sửa được từ UI.",
    "page.discovery.title": "Khám phá",
    "page.discovery.subtitle": "Tìm kiếm và theo dõi creator đa nền tảng",
    "page.discovery.heading": "Tìm creator để ghi hình.",
    "page.discovery.description":
      "Tìm theo handle trên các adapter đã bật. Kết quả được cache và đánh dấu cache tag.",
    "page.discovery.inputPlaceholder": "Nhập username hoặc từ khoá tìm kiếm...",
    "page.discovery.empty": "Nhập từ khoá rồi nhấn Tìm kiếm để gọi endpoint discovery.",
    "page.discovery.notFound": "Không tìm thấy profile nào cho “{q}”.",
    "page.discovery.search": "Tìm kiếm",
    "page.discovery.platformUnsupported": "platform không hỗ trợ",
    "page.discovery.cached": "đã cache",
    "page.discovery.degraded": "lỗi tạm thời",
    "page.discovery.degradedHint":
      "Nguồn tìm kiếm đang gặp sự cố tạm thời (bị giới hạn hoặc chậm) — kết quả có thể thiếu. Vui lòng thử lại.",
    "page.targets.title": "Targets",
    "page.targets.subtitle": "Loading targets…",
    "page.targets.filterPlaceholder": "Lọc theo username hoặc tên…",
    "page.targets.filterAll": "Tất cả trạng thái",
    "page.targets.filterActive": "Đang hoạt động (Active)",
    "page.targets.filterPaused": "Tạm dừng (Paused)",
    "page.targets.filterLive": "Đang Live",
    "page.targets.filterOffline": "Ngoại tuyến (Offline)",
    "page.targets.statusFilter": "Trạng thái",
    "page.targets.empty": "Chưa theo dõi target nào. Thêm một handle để bắt đầu ghi hình.",
    "page.targets.emptyFiltered": "Không có target nào khớp “{q}”.",
    "page.targets.lastChecked": "last checked",
    "page.targets.status": "status",
    "page.targets.quality": "quality",
    "page.targets.interval": "interval",
    "page.targets.page": "mỗi trang",
    "page.targets.pageLabel": "{from}–{to} / {total} target",
    "page.recordings.title": "Bản ghi",
    "page.recordings.loading": "Loading recordings…",
    "page.recordings.empty": "Chưa có bản ghi nào.",
    "page.recordings.filterPlaceholder": "storage key hoặc username…",
    "page.recordings.allTargets": "Tất cả target",
    "page.recordings.deleteTitle": "Xoá {n} bản ghi?",
    "page.recordings.deleteDescription":
      "Backend nhận yêu cầu và xoá bất đồng bộ (202 accepted). File trên storage sẽ bị xoá vĩnh viễn.",
    "page.recordings.deleteConfirm": "Xoá tất cả",
    "page.recordings.refresh": "Làm mới",
    "page.webhooks.title": "Webhooks",
    "page.webhooks.empty": "Chưa có webhook nào. Thêm một endpoint để nhận sự kiện.",
    "page.webhooks.deleteTitle": "Xoá webhook này?",
    "page.webhooks.deleteDescription":
      "Backend sẽ ngừng gửi sự kiện tới {url}. Thao tác không hoàn tác được.",
    "page.webhooks.deleteConfirm": "Xoá webhook",
    "page.webhooks.scope.all": "scope: tất cả targets",
    "page.webhooks.scope.target": "scope: @{username}",
    "page.webhooks.enabled": "enabled",
    "page.webhooks.disabled": "disabled",
    "page.recording.title": "Bản ghi",
    "page.recording.loading": "Loading…",
    "page.recording.all": "Tất cả recordings",
    "page.recording.deleteTitle": "Xoá bản ghi này?",
    "page.recording.deleteDescription":
      "Backend nhận yêu cầu và xử lý bất đồng bộ (202 accepted). File trên storage sẽ bị xoá vĩnh viễn.",
    "page.recording.deleteConfirm": "Xoá bản ghi",
    "page.target.title": "Target",
    "page.target.loading": "Loading…",
    "page.target.all": "Tất cả targets",
    "page.target.deleteTitle": "Xoá target @{username}?",
    "page.target.deleteDescription":
      "Session đang chạy sẽ bị dừng và các bản ghi liên quan sẽ được đưa vào hàng đợi xoá. Thao tác không hoàn tác được.",
    "page.target.deleteConfirm": "Xoá target",
    "page.login.title": "Đăng nhập",
    "page.login.subtitle": "Xác thực tài khoản của bạn để truy cập bảng điều khiển StreamKeeper.",
    "page.login.reason":
      "Phiên làm việc đã hết hạn hoặc không có quyền truy cập. Vui lòng đăng nhập lại.",
    "page.login.missingEnv": "Chưa khai báo VITE_API_BASE_URL, FE chưa biết gọi backend ở đâu.",
    "page.login.apiKey": "API Key",
    "page.login.placeholder": "sk_...",
    "page.login.apiKeyRequired": "Vui lòng nhập API key.",
    "page.login.help": "API key được lưu trong trình duyệt này",
    "page.login.submit": "Đăng nhập bằng API Key",
    "page.login.note": "Console riêng tư — một người dùng",
    "page.login.success": "Đăng nhập thành công",
    "overview.archiveNote": "{n} bản ghi · {d}",
    "overview.simulatedFeed": "simulated feed — đang bật mock API",
    "overview.streamLive": "Luồng sự kiện thời gian thực · SSE {status}",
    "recordings.subtitle": "{n} bản ghi · offset {o}",
    "recordings.allTargets": "Tất cả target",
    "recordings.clearFilters": "Xoá bộ lọc",
    "recordings.selectAll": "Chọn tất cả ({n})",
    "recordings.selected": "đã chọn {n}",
    "recordings.deleteN": "Xoá {n} bản ghi",
    "recordings.deselect": "Bỏ chọn",
    "recordings.emptyPage": "Chưa có bản ghi nào ở trang này.",
    "recordings.emptyFiltered": "Không có bản ghi nào khớp bộ lọc hiện tại.",
    "recordings.targetUnknown": "target không xác định",
    "recordings.searchLabel": "tìm kiếm",
    "recordings.targetLabel": "target",
    "recordings.fromDate": "từ ngày",
    "recordings.toDate": "đến ngày",
    "recordings.perPage": "mỗi trang",
    "recordings.perPageOption": "{n} / trang",
    "targets.subtitlePage": "{total} targets · {live} live · trang {p}/{pages}",
    "target.deletedToast": "Đã xoá @{username}",
    "target.deletedToastDesc": "{sessions} session dừng · {recordings} bản ghi đang xoá",
    "target.infoSubtitle": "Thông tin target",
    "target.recentSessions": "Phiên ghi hình gần đây",
    "target.noSessions": "Chưa có session nào.",
    "target.notStarted": "chưa bắt đầu",
    "target.recordingsList": "Danh sách bản ghi",
    "target.noRecordings": "Chưa có bản ghi nào.",
    "target.unknownTarget": "Không xác định được target.",
  },
  en: {
    "app.overview": "Overview",
    "app.targets": "Targets",
    "app.recordings": "Recordings",
    "app.discovery": "Discovery",
    "app.webhooks": "Webhooks",
    "app.settings": "Settings",
    "app.login": "Login",
    "overview.subtitle": "Live signal, active recordings, and archive throughput at a glance.",
    "overview.addTarget": "Add target",
    "overview.liveNow": "Live now",
    "overview.liveNow.note": "of {n} targets in your visible scope",
    "overview.recording": "Recording",
    "overview.recording.note": "sessions recording · may be fewer than live",
    "overview.archive": "Archive (this page)",
    "overview.pausedTargets": "Paused targets",
    "overview.pausedTargets.note": "status = paused",
    "overview.trend.title": "Archive throughput by day",
    "overview.trend.byTarget": "Storage by target ({n} recent recordings)",
    "overview.broadcastingNow": "Broadcasting now",
    "overview.activeSessions": "Active sessions",
    "overview.eventStream": "Event stream",
    "overview.latestRecordings": "Latest recordings",
    "overview.empty.live": "No live signal right now.",
    "overview.empty.sessions": "No active sessions.",
    "overview.empty.events": "No events yet.",
    "overview.empty.recordings": "No recordings yet.",
    "overview.noSession": "no session yet",
    "common.loading": "Loading…",
    "common.error": "Failed to load data",
    "common.retry": "Retry",
    "common.refresh": "Refresh",
    "common.save": "Save",
    "common.clear": "Clear",
    "common.cancel": "Cancel",
    "common.search": "Search",
    "common.previous": "Previous",
    "common.next": "Next",
    "common.allTargets": "All targets",
    "common.allRecordings": "All recordings",
    "common.addTarget": "Add target",
    "common.delete": "Delete",
    "common.pause": "Pause",
    "common.resume": "Resume",
    "common.stop": "Stop",
    "common.download": "Download",
    "common.export": "Export MP4",
    "common.filter": "Filter",
    "common.target": "target",
    "common.targets": "targets",
    "page.settings.title": "Settings",
    "page.settings.subtitle": "Account, storage, and console preferences",
    "page.system.title": "System",
    "page.system.subtitle": "CPU, RAM, config and realtime logs",
    "page.settings.apiTitle": "Security & Authentication",
    "page.settings.mockTitle": "Mock API",
    "page.settings.runtimeTitle": "Runtime configuration (read-only)",
    "page.settings.runtimeHint":
      "Storage backend, default throughput, check interval, language and notifications are configured via backend environment variables; they cannot be edited from the UI.",
    "page.discovery.title": "Discovery",
    "page.discovery.subtitle": "Search and track creators across platforms",
    "page.discovery.heading": "Find creators to record.",
    "page.discovery.description":
      "Search by handle across the enabled platform adapters. Cached results are marked with the cache tag.",
    "page.discovery.inputPlaceholder": "Enter username or search keyword...",
    "page.discovery.empty": "Enter a keyword and press Search to call the discovery endpoint.",
    "page.discovery.notFound": "No profiles found for “{q}”.",
    "page.discovery.search": "Search",
    "page.discovery.platformUnsupported": "platform unsupported",
    "page.discovery.cached": "cached",
    "page.discovery.degraded": "temporary failure",
    "page.discovery.degradedHint":
      "The search sources are temporarily failing (rate-limited or slow) — results may be incomplete. Please try again.",
    "page.targets.title": "Targets",
    "page.targets.subtitle": "Loading targets…",
    "page.targets.filterPlaceholder": "Filter by username or name…",
    "page.targets.filterAll": "All statuses",
    "page.targets.filterActive": "Active",
    "page.targets.filterPaused": "Paused",
    "page.targets.filterLive": "Live",
    "page.targets.filterOffline": "Offline",
    "page.targets.statusFilter": "Status",
    "page.targets.empty": "No targets are being tracked yet. Add a handle to start recording.",
    "page.targets.emptyFiltered": "No target matches “{q}”.",
    "page.targets.lastChecked": "last checked",
    "page.targets.status": "status",
    "page.targets.quality": "quality",
    "page.targets.interval": "interval",
    "page.targets.page": "per page",
    "page.targets.pageLabel": "{from}–{to} / {total} targets",
    "page.recordings.title": "Recordings",
    "page.recordings.loading": "Loading recordings…",
    "page.recordings.empty": "No recordings yet.",
    "page.recordings.filterPlaceholder": "storage key or username…",
    "page.recordings.allTargets": "All targets",
    "page.recordings.deleteTitle": "Delete {n} recordings?",
    "page.recordings.deleteDescription":
      "The backend accepts the request and deletes asynchronously (202 accepted). Files on storage will be permanently removed.",
    "page.recordings.deleteConfirm": "Delete all",
    "page.recordings.refresh": "Refresh",
    "page.webhooks.title": "Webhooks",
    "page.webhooks.empty": "No webhooks yet. Add an endpoint to receive events.",
    "page.webhooks.deleteTitle": "Delete this webhook?",
    "page.webhooks.deleteDescription":
      "The backend will stop sending events to {url}. This action cannot be undone.",
    "page.webhooks.deleteConfirm": "Delete webhook",
    "page.webhooks.scope.all": "scope: all targets",
    "page.webhooks.scope.target": "scope: @{username}",
    "page.webhooks.enabled": "enabled",
    "page.webhooks.disabled": "disabled",
    "page.recording.title": "Recording",
    "page.recording.loading": "Loading…",
    "page.recording.all": "All recordings",
    "page.recording.deleteTitle": "Delete this recording?",
    "page.recording.deleteDescription":
      "The backend accepts the request and processes it asynchronously (202 accepted). Files in storage will be permanently removed.",
    "page.recording.deleteConfirm": "Delete recording",
    "page.target.title": "Target",
    "page.target.loading": "Loading…",
    "page.target.all": "All targets",
    "page.target.deleteTitle": "Delete target @{username}?",
    "page.target.deleteDescription":
      "Running sessions will be stopped and related recordings will be queued for deletion. This action cannot be undone.",
    "page.target.deleteConfirm": "Delete target",
    "page.login.title": "Sign In",
    "page.login.subtitle":
      "Authenticate your account to access the StreamKeeper broadcast console.",
    "page.login.reason": "Your session has expired or is unauthorized. Please sign in again.",
    "page.login.missingEnv":
      "VITE_API_BASE_URL is not configured yet, so the frontend does not know where to call the backend.",
    "page.login.apiKey": "API Key",
    "page.login.placeholder": "sk_...",
    "page.login.apiKeyRequired": "Please enter your API key.",
    "page.login.help": "API key is stored in this browser only",
    "page.login.submit": "Sign in with API Key",
    "page.login.note": "Private console — single operator",
    "page.login.success": "Sign in successful",
    "overview.archiveNote": "{n} recordings · {d}",
    "overview.simulatedFeed": "simulated feed — mock API is on",
    "overview.streamLive": "Real-time event stream · SSE {status}",
    "recordings.subtitle": "{n} recordings · offset {o}",
    "recordings.allTargets": "All targets",
    "recordings.clearFilters": "Clear filters",
    "recordings.selectAll": "Select all ({n})",
    "recordings.selected": "{n} selected",
    "recordings.deleteN": "Delete {n} recordings",
    "recordings.deselect": "Deselect",
    "recordings.emptyPage": "No recordings on this page yet.",
    "recordings.emptyFiltered": "No recordings match the current filters.",
    "recordings.targetUnknown": "unknown target",
    "recordings.searchLabel": "search",
    "recordings.targetLabel": "target",
    "recordings.fromDate": "from date",
    "recordings.toDate": "to date",
    "recordings.perPage": "per page",
    "recordings.perPageOption": "{n} / page",
    "targets.subtitlePage": "{total} targets · {live} live · page {p}/{pages}",
    "target.deletedToast": "Deleted @{username}",
    "target.deletedToastDesc":
      "{sessions} sessions stopped · {recordings} recordings queued for deletion",
    "target.infoSubtitle": "Target details",
    "target.recentSessions": "Recent recording sessions",
    "target.noSessions": "No sessions yet.",
    "target.notStarted": "not started",
    "target.recordingsList": "Recordings",
    "target.noRecordings": "No recordings yet.",
    "target.unknownTarget": "Could not identify the target.",
  },
} as const;
