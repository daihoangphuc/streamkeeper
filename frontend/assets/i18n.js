// Client-side i18n (mirrors server locales for UI strings). EN/VI.
const STORE_KEY = "sk_lang";
export const SUPPORTED = ["en", "vi"];

export const MESSAGES = {
  en: {
    "brand.tagline": "Live-stream auto-recorder",
    "nav.overview": "Overview",
    "nav.targets": "Targets",
    "nav.recordings": "Recordings",
    "nav.webhooks": "Webhooks",
    "action.signout": "Sign out",
    "action.close": "Close",
    "action.cancel": "Cancel",
    "action.save": "Save",
    "action.delete": "Delete",
    "action.retry": "Retry",
    "theme.toggle": "Toggle theme",
    "common.loading": "Loading\u2026",
    "common.error_generic": "Something went wrong.",
    "common.optional": "optional",
    "common.none": "\u2014",
    "auth.title": "Welcome to StreamKeeper",
    "auth.desc": "Paste your API key to open the dashboard.",
    "auth.placeholder": "sk_\u2026",
    "auth.submit": "Continue",
    "auth.hint": "No key yet? Generate one on the server:",
    "auth.invalid": "Invalid or missing API key.",
    "overview.targets": "Targets",
    "overview.live": "Live now",
    "overview.recordings": "Recordings",
    "overview.livenow": "Live now",
    "overview.none_live": "No targets are live right now.",
    "overview.recent": "Recent recordings",
    "overview.no_recordings": "No recordings yet.",
    "targets.section": "Monitored targets",
    "targets.sub": "Add a username and StreamKeeper records automatically when it goes live.",
    "targets.username": "Username",
    "targets.username_ph": "@username",
    "targets.platform": "Platform",
    "targets.quality": "Quality",
    "targets.interval": "Check every",
    "targets.interval_unit": "sec",
    "targets.add": "Add target",
    "targets.empty": "No targets yet. Add your first one above.",
    "targets.k_status": "Status",
    "targets.k_quality": "Quality",
    "targets.k_interval": "Interval",
    "targets.sessions": "Sessions",
    "targets.edit": "Edit",
    "targets.stop": "Stop recording",
    "targets.confirm_stop": "Stop recording now? Footage captured so far will be saved and this target will be paused.",
    "targets.confirm_delete": "Remove this target from your watchlist?",
    "targets.enabled": "Enabled",
    "targets.last_check": "Last checked",
    "status.active": "Active",
    "status.paused": "Paused",
    "status.error": "Error",
    "status.not_found": "Not found",
    "live.badge": "LIVE",
    "live.offline": "Offline",
    "sess.pending": "Pending",
    "sess.claimed": "Claimed",
    "sess.recording": "Recording",
    "sess.finalizing": "Finalizing",
    "sess.completed": "Completed",
    "sess.failed": "Failed",
    "sess.orphaned": "Orphaned",
    "sessions.title": "Recording sessions",
    "sessions.started": "Started",
    "sessions.ended": "Ended",
    "sessions.empty": "No sessions recorded for this target yet.",
    "rec.filter_all": "All targets",
    "rec.empty": "No recordings yet.",
    "rec.duration": "Duration",
    "rec.resolution": "Resolution",
    "rec.size": "Size",
    "rec.codec": "Codec",
    "rec.created": "Recorded",
    "rec.download": "Download",
    "rec.confirm_delete": "Delete this recording permanently?",
    "wh.section": "Webhooks",
    "wh.sub": "Get notified when recordings start, finish, or fail.",
    "wh.url": "Endpoint URL",
    "wh.url_ph": "https://example.com/hook",
    "wh.events": "Events",
    "wh.target": "Target",
    "wh.all_targets": "All targets",
    "wh.create": "Create webhook",
    "wh.empty": "No webhooks configured.",
    "wh.scope": "Scope",
    "event.recording.started": "Recording started",
    "event.recording.finished": "Recording finished",
    "event.recording.failed": "Recording failed",
    "event.target.error": "Target error",
    "quality.source": "Source",
    "quality.fhd": "1080p",
    "quality.hd": "720p",
    "quality.sd": "480p",
    "toast.added": "Target added.",
    "toast.updated": "Saved.",
    "toast.deleted": "Deleted.",
    "toast.created": "Created.",
    "toast.download": "Preparing download\u2026",
    "toast.stopped": "Recording stopped \u2014 footage saved.",
    "footer": "StreamKeeper \u00b7 backend-first live recorder"
  },
  vi: {
    "brand.tagline": "Tự động ghi livestream",
    "nav.overview": "Tổng quan",
    "nav.targets": "Đối tượng",
    "nav.recordings": "Bản ghi",
    "nav.webhooks": "Webhook",
    "action.signout": "Đăng xuất",
    "action.close": "Đóng",
    "action.cancel": "Hủy",
    "action.save": "Lưu",
    "action.delete": "Xóa",
    "action.retry": "Thử lại",
    "theme.toggle": "Đổi giao diện sáng/tối",
    "common.loading": "Đang tải\u2026",
    "common.error_generic": "Đã xảy ra lỗi.",
    "common.optional": "tùy chọn",
    "common.none": "\u2014",
    "auth.title": "Chào mừng đến StreamKeeper",
    "auth.desc": "Dán API key của bạn để mở bảng điều khiển.",
    "auth.placeholder": "sk_\u2026",
    "auth.submit": "Tiếp tục",
    "auth.hint": "Chưa có key? Tạo trên máy chủ:",
    "auth.invalid": "API key không hợp lệ hoặc bị thiếu.",
    "overview.targets": "Đối tượng",
    "overview.live": "Đang phát",
    "overview.recordings": "Bản ghi",
    "overview.livenow": "Đang phát trực tiếp",
    "overview.none_live": "Hiện chưa có đối tượng nào đang phát.",
    "overview.recent": "Bản ghi gần đây",
    "overview.no_recordings": "Chưa có bản ghi nào.",
    "targets.section": "Đối tượng đang theo dõi",
    "targets.sub": "Thêm username, StreamKeeper sẽ tự ghi hình ngay khi họ lên sóng.",
    "targets.username": "Tên người dùng",
    "targets.username_ph": "@username",
    "targets.platform": "Nền tảng",
    "targets.quality": "Chất lượng",
    "targets.interval": "Kiểm tra mỗi",
    "targets.interval_unit": "giây",
    "targets.add": "Thêm đối tượng",
    "targets.empty": "Chưa có đối tượng nào. Thêm đối tượng đầu tiên ở trên.",
    "targets.k_status": "Trạng thái",
    "targets.k_quality": "Chất lượng",
    "targets.k_interval": "Chu kỳ",
    "targets.sessions": "Phiên ghi",
    "targets.edit": "Sửa",
    "targets.stop": "Dừng ghi",
    "targets.confirm_stop": "Dừng ghi ngay bây giờ? Phần đã quay sẽ được lưu lại và đối tượng sẽ tạm dừng theo dõi.",
    "targets.confirm_delete": "Xóa đối tượng này khỏi danh sách theo dõi?",
    "targets.enabled": "Bật theo dõi",
    "targets.last_check": "Kiểm tra lần cuối",
    "status.active": "Đang bật",
    "status.paused": "Tạm dừng",
    "status.error": "Lỗi",
    "status.not_found": "Không tồn tại",
    "live.badge": "TRỰC TIẾP",
    "live.offline": "Ngoại tuyến",
    "sess.pending": "Chờ xử lý",
    "sess.claimed": "Đã nhận",
    "sess.recording": "Đang ghi",
    "sess.finalizing": "Đang hoàn tất",
    "sess.completed": "Hoàn thành",
    "sess.failed": "Thất bại",
    "sess.orphaned": "Bị bỏ rơi",
    "sessions.title": "Các phiên ghi hình",
    "sessions.started": "Bắt đầu",
    "sessions.ended": "Kết thúc",
    "sessions.empty": "Đối tượng này chưa có phiên ghi nào.",
    "rec.filter_all": "Tất cả đối tượng",
    "rec.empty": "Chưa có bản ghi nào.",
    "rec.duration": "Thời lượng",
    "rec.resolution": "Độ phân giải",
    "rec.size": "Dung lượng",
    "rec.codec": "Codec",
    "rec.created": "Ghi lúc",
    "rec.download": "Tải xuống",
    "rec.confirm_delete": "Xóa vĩnh viễn bản ghi này?",
    "wh.section": "Webhook",
    "wh.sub": "Nhận thông báo khi bản ghi bắt đầu, kết thúc hoặc thất bại.",
    "wh.url": "URL điểm nhận",
    "wh.url_ph": "https://example.com/hook",
    "wh.events": "Sự kiện",
    "wh.target": "Đối tượng",
    "wh.all_targets": "Tất cả đối tượng",
    "wh.create": "Tạo webhook",
    "wh.empty": "Chưa cấu hình webhook nào.",
    "wh.scope": "Phạm vi",
    "event.recording.started": "Bắt đầu ghi",
    "event.recording.finished": "Ghi xong",
    "event.recording.failed": "Ghi thất bại",
    "event.target.error": "Đối tượng lỗi",
    "quality.source": "Gốc",
    "quality.fhd": "1080p",
    "quality.hd": "720p",
    "quality.sd": "480p",
    "toast.added": "Đã thêm đối tượng.",
    "toast.updated": "Đã lưu.",
    "toast.deleted": "Đã xóa.",
    "toast.created": "Đã tạo.",
    "toast.download": "Đang chuẩn bị tải xuống\u2026",
    "toast.stopped": "Đã dừng ghi \u2014 phần đã quay được lưu.",
    "footer": "StreamKeeper \u00b7 ghi hình ưu tiên backend"
  }
};

function detect() {
  const saved = localStorage.getItem(STORE_KEY);
  if (saved && SUPPORTED.includes(saved)) return saved;
  const attr = document.documentElement.dataset.defaultLang;
  if (attr && SUPPORTED.includes(attr)) return attr;
  const nav = (navigator.language || "en").slice(0, 2).toLowerCase();
  return SUPPORTED.includes(nav) ? nav : "en";
}

let _lang = detect();

export function getLang() { return _lang; }
export function setLang(l) {
  if (!SUPPORTED.includes(l)) return;
  _lang = l;
  localStorage.setItem(STORE_KEY, l);
  document.documentElement.lang = l;
}
export function t(key, params) {
  const table = MESSAGES[_lang] || MESSAGES.en;
  let s = table[key];
  if (s === undefined) s = MESSAGES.en[key];
  if (s === undefined) s = key;
  if (params) for (const k in params) s = s.split("{" + k + "}").join(String(params[k]));
  return s;
}
export function localeTag() { return _lang === "vi" ? "vi-VN" : "en-US"; }
export function formatBytes(n) {
  if (n == null) return "\u2014";
  const u = ["B", "KB", "MB", "GB", "TB"]; let i = 0, x = Number(n);
  while (x >= 1024 && i < u.length - 1) { x /= 1024; i++; }
  return (x < 10 && i > 0 ? x.toFixed(1) : Math.round(x)) + " " + u[i];
}
export function formatDuration(s) {
  if (s == null) return "\u2014";
  s = Math.floor(Number(s));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  const p = (v) => String(v).padStart(2, "0");
  return h > 0 ? h + ":" + p(m) + ":" + p(sec) : m + ":" + p(sec);
}
export function formatDate(iso) {
  if (!iso) return "\u2014";
  try { return new Intl.DateTimeFormat(localeTag(), { dateStyle: "medium", timeStyle: "short" }).format(new Date(iso)); }
  catch { return String(iso); }
}
