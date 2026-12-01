/**
 * i18n tối giản cho StreamKeeper console (không dependency, mặc định VI + lazy-load EN).
 */
import { useCallback, useSyncExternalStore } from "react";

export type Lang = "vi" | "en";

const STORAGE_KEY = "streamkeeper.lang";

const listeners = new Set<() => void>();
let cached: Lang | null = null;
let hydrated = false;
let dictVersion = 0;
let snapshotToken = "vi:0";

function updateSnapshotToken() {
  snapshotToken = `${cached ?? "vi"}:${dictVersion}`;
}

function syncHtmlLang(lang: Lang) {
  if (typeof document !== "undefined") {
    document.documentElement.lang = lang;
  }
}

function read(): Lang {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === "vi" || raw === "en") return raw;
  } catch {
    /* private mode */
  }
  return "vi";
}

if (typeof window !== "undefined") {
  cached = read();
  hydrated = true;
  updateSnapshotToken();
  syncHtmlLang(cached);
  window.addEventListener("storage", (e) => {
    if (e.key !== STORAGE_KEY) return;
    const next = read();
    if (next === cached) return;
    cached = next;
    syncHtmlLang(next);
    if (next === "en") void ensureEn();
    updateSnapshotToken();
    listeners.forEach((l) => l());
  });
}

export function getLang(): Lang {
  if (typeof window === "undefined") return "vi";
  if (!hydrated) {
    cached = read();
    hydrated = true;
    updateSnapshotToken();
  }
  return cached as Lang;
}

export function setLang(lang: Lang) {
  cached = lang;
  hydrated = true;
  syncHtmlLang(lang);
  if (lang === "en") void ensureEn();
  try {
    localStorage.setItem(STORAGE_KEY, lang);
  } catch {
    /* keep in-memory */
  }
  updateSnapshotToken();
  listeners.forEach((l) => l());
}

export function preloadActiveLang(): Promise<void> {
  if (getLang() === "en") {
    return ensureEn();
  }
  return Promise.resolve();
}

function subscribe(cb: () => void) {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function useLang(): Lang {
  return useSyncExternalStore(subscribe, getLang, () => "vi");
}

export function useT(): (key: I18nKey) => string {
  const snapshot = useSyncExternalStore(
    subscribe,
    () => snapshotToken,
    () => "vi:0",
  );
  return useCallback(
    (key: I18nKey) => {
      const lang: Lang = snapshot.startsWith("en:") ? "en" : "vi";
      return translate(key, lang);
    },
    [snapshot],
  );
}

export type I18nKey = keyof typeof vi;

const vi = {
  "app.overview": "Tổng quan",
  "overview.subtitle": "Tín hiệu live, phiên đang ghi và nhịp lưu trữ trong một màn hình.",
  "overview.addTarget": "Thêm target",
  "overview.liveNow": "Live bây giờ",
  "overview.liveNow.note": "trên {n} targets",
  "overview.liveNow.hint":
    "Đếm số TARGET đang live: gồm target có phiên pending/claimed/recording HOẶC target được đánh dấu is_live. Không phải số phiên ghi — nên con số này có thể lớn hơn 'Đang ghi'.",
  "overview.recording": "Đang ghi",
  "overview.recording.note": "trên {n} targets · {l} đang live",
  "overview.recording.hint":
    "Đếm số PHIÊN có ffmpeg đang thật sự ghi (status = recording). Target đang live nhưng session còn pending/claimed, hoặc chỉ có cờ is_live, sẽ không tính vào đây — nên số này thường nhỏ hơn 'Live bây giờ'.",
  "overview.archive": "Tổng dung lượng",
  "overview.archive.hint":
    "Tổng của mọi bản ghi đã hoàn tất mà tài khoản bạn thấy — không giới hạn số trang, không lọc theo ngày. Biểu đồ bên dưới là riêng 14 ngày gần đây.",
  "overview.pausedTargets": "Targets tạm dừng",
  "overview.pausedTargets.note": "status = paused",
  "overview.trend.title": "Nhịp lưu trữ theo ngày",
  "overview.trend.unavailable": "Không tải được thống kê lưu trữ",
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
  "common.error": "Không tải được dữ liệu",
  "common.retry": "Thử lại",
  "common.refresh": "Làm mới",
  "common.cancel": "Huỷ",
  "common.previous": "Trước",
  "common.next": "Sau",
  "common.delete": "Xoá",
  "common.pause": "Tạm dừng",
  "common.resume": "Tiếp tục",
  "common.stop": "Dừng",
  "common.export": "Xuất MP4",
  "page.settings.title": "Cài đặt",
  "page.settings.subtitle": "Tài khoản, lưu trữ và tùy chọn console",
  "page.system.title": "Hệ thống",
  "page.system.subtitle": "CPU, RAM, cấu hình và log realtime",
  "page.discovery.title": "Khám phá",
  "page.discovery.subtitle": "Tìm kiếm và theo dõi creator đa nền tảng",
  "page.discovery.heading": "Tìm creator để ghi hình.",
  "page.discovery.description":
    "Tìm theo handle trên các adapter đã bật. Kết quả được cache và đánh dấu cache tag.",
  "page.discovery.inputPlaceholder": "Nhập username hoặc từ khoá tìm kiếm…",
  "page.discovery.empty": "Nhập từ khoá rồi nhấn Tìm kiếm để gọi endpoint discovery.",
  "page.discovery.notFound": "Không tìm thấy profile nào cho “{q}”.",
  "page.discovery.search": "Tìm kiếm",
  "page.discovery.platformUnsupported": "platform không hỗ trợ",
  "page.discovery.cached": "đã cache",
  "page.discovery.degraded": "lỗi tạm thời",
  "page.discovery.degradedHint":
    "Nguồn tìm kiếm đang gặp sự cố tạm thời (bị giới hạn hoặc chậm) — kết quả có thể thiếu. Vui lòng thử lại.",
  "page.targets.title": "Targets",
  "page.targets.filterPlaceholder": "Lọc theo username hoặc tên…",
  "page.targets.filterAll": "Tất cả trạng thái",
  "page.targets.filterActive": "Đang hoạt động (Active)",
  "page.targets.filterPaused": "Tạm dừng (Paused)",
  "page.targets.filterLive": "Đang Live",
  "page.targets.filterOffline": "Ngoại tuyến (Offline)",
  "page.targets.statusFilter": "Trạng thái",
  "page.targets.empty": "Chưa theo dõi target nào. Thêm một handle để bắt đầu ghi hình.",
  "page.targets.emptyFiltered": "Không có target nào khớp “{q}”.",
  "page.targets.status": "status",
  "page.targets.page": "mỗi trang",
  "page.targets.pageLabel": "{from}–{to} / {total} target",
  "page.recordings.title": "Bản ghi",
  "page.recordings.loading": "Loading recordings…",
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
  "page.login.placeholder": "sk_…",
  "page.login.apiKeyRequired": "Vui lòng nhập API key.",
  "page.login.help": "API key được lưu trong trình duyệt này",
  "page.login.submit": "Đăng nhập bằng API Key",
  "page.login.note": "Console riêng tư — một người dùng",
  "overview.archiveNote": "{n} bản ghi · {d}",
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
  "recordings.fromDate": "từ ngày",
  "recordings.toDate": "đến ngày",
  "recordings.perPage": "mỗi trang",
  "targets.subtitlePage": "{total} targets · {live} live · trang {p}/{pages}",
  "target.deletedToast": "Đã xoá @{username}",
  "target.deletedToastDesc": "{sessions} session dừng · {recordings} bản ghi đang xoá",
  "target.infoSubtitle": "Thông tin target",
  "target.recentSessions": "Phiên ghi hình gần đây",
  "target.noSessions": "Chưa có session nào.",
  "target.notStarted": "chưa bắt đầu",
  "target.recordingsList": "Danh sách bản ghi",
  "target.noRecordings": "Chưa có bản ghi nào.",
  "targets.bulkButton": "Thêm hàng loạt",
  "targets.bulkTitle": "Thêm nhiều targets cùng lúc",
  "targets.bulkDescription":
    "Dán danh sách @username hoặc URL TikTok (mỗi dòng một tên, hoặc cách nhau bởi dấu phẩy).",
  "targets.bulkPlaceholder": "@streamer_1\nhttps://www.tiktok.com/@streamer_2\nstreamer_3",
  "targets.bulkCount": "Đã nhận diện {n} handle hợp lệ",
  "targets.bulkSubmit": "Thêm {n} targets",
  "targets.bulkSuccess": "Đã thêm {created} target mới (cập nhật {existing} target đã có).",
  "nav.overview": "Tổng quan",
  "nav.discovery": "Khám phá",
  "nav.targets": "Targets",
  "nav.recordings": "Bản ghi",
  "nav.pricing": "Bảng giá",
  "nav.nodes": "Edge Nodes",
  "nav.proxies": "Proxies & Anti-Bot",
  "nav.webhooks": "Webhooks",
  "nav.users": "Người dùng",
  "nav.guide": "Hướng dẫn",
  "nav.system": "Hệ thống",
  "nav.settings": "Cài đặt",
  "shell.expandSidebar": "Mở rộng sidebar",
  "shell.collapseSidebar": "Thu gọn sidebar",
  "shell.openNav": "Mở menu điều hướng",
  "shell.navTitle": "Điều hướng StreamKeeper",
  "shell.session": "Phiên làm việc",
  "shell.skipToContent": "Bỏ qua tới nội dung chính",
  "shell.langSwitch": "Switch to English",
  "shell.langTitle": "English",
  "shell.themeToLight": "Chuyển sang giao diện sáng",
  "shell.themeToDark": "Chuyển sang giao diện tối",
  "shell.themeLight": "Giao diện sáng",
  "shell.themeDark": "Giao diện tối",
  "shell.logout": "Đăng xuất",
  "shell.logoutTitle": "Đăng xuất khỏi console?",
  "shell.logoutDesc": "Phiên làm việc hiện tại sẽ kết thúc. Bạn sẽ quay về màn hình đăng nhập.",
  "shell.logoutConfirm": "Đăng xuất",
  "shell.logoutStay": "Ở lại",
  "shell.logoutSuccess": "Đã đăng xuất",
  "shell.logoutSuccessDesc": "Phiên làm việc đã kết thúc an toàn.",
  "auth.authorizing": "Đang xác thực phiên làm việc…",
  "auth.checking": "Đang kiểm tra phiên đăng nhập…",
  "auth.verifyingAdmin": "Đang kiểm tra quyền quản trị…",
  "notFound.eyebrow": "Mất tín hiệu",
  "notFound.title": "404",
  "notFound.description": "Đường dẫn này không tồn tại trên console.",
  "notFound.action": "Quay về tổng quan",
  "errorBoundary.title": "Lỗi hiển thị console",
  "errorBoundary.description":
    "Đã xảy ra sự cố ở màn hình này. Thử tải lại hoặc quay về trang tổng quan.",
  "errorBoundary.retry": "Thử lại",
  "errorBoundary.overview": "Tổng quan",
} as const;

type ViDict = typeof vi;
const dict: { vi: ViDict; en: Partial<ViDict> } = { vi, en: {} };
let enLoad: Promise<void> | null = null;

/** Load the lazy English chunk. A failed import is discarded so a later
 * setLang("en") can retry (e.g. in a tab that survived a deploy). */
function ensureEn(): Promise<void> {
  if (!enLoad) {
    enLoad = import("./i18n.en")
      .then((m) => {
        dict.en = m.default as unknown as Partial<ViDict>;
        dictVersion += 1;
        updateSnapshotToken();
        listeners.forEach((l) => l());
      })
      .catch((error: unknown) => {
        enLoad = null;
        console.warn("[i18n] English chunk failed to load, using VI", error);
      });
  }
  return enLoad;
}

/** Pure lookup shared by useT() and the retry regression test. */
export function translate(key: I18nKey, lang: Lang = getLang()): string {
  return dict[lang]?.[key] ?? dict.vi[key] ?? key;
}
