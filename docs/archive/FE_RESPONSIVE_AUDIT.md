# FE Audit & Mobile Responsive Standardization

Ghi nhận phân tích toàn bộ frontend (`frontend/src`) và các thay đổi chuẩn hóa layout/UI
cho mobile. Kiểm chứng bằng `typecheck`, `lint`, `build` và đo DOM trực tiếp ở viewport 394px.

## 1. Hiện trạng FE (đã phân tích)

- Stack: React 19 + TanStack Router (file-based) + TanStack Query + Tailwind v4 + shadcn/Radix.
- Cấu trúc: 14 route file trong `src/routes` (12 trang dùng `page-container`, cộng `__root` và `login`), 20+ component dùng chung trong `src/components`,
  lớp repository (`src/lib/repositories`) là điểm vào duy nhất của dữ liệu.
- Khung app: `__root.tsx` giữ sidebar cố định (`app-frame` = `100dvh`), `<main>` cuộn riêng.
  Dưới `lg` sidebar ẩn, điều hướng nằm trong `Sheet` (MobileNav). Topbar đã `flex-wrap`.

### Vấn đề tìm thấy

| # | Vấn đề | Bằng chứng |
|---|--------|-----------|
| 1 | Hệ token thiết kế trong `styles.css` (`page-container`, `page-header-title`, `metric-*`, `section-*`) **được định nghĩa nhưng không ai dùng** — grep chỉ trả về chính file định nghĩa. Mọi trang tự viết `space-y-6 p-4 sm:p-6`. | `grep page-container src` → chỉ `styles.css` |
| 2 | Trang detail (`targets.$id`, `recordings.$id`) dùng `p-6` cố định: 24px lề trên mobile trong khi các trang khác 16px → lệch 8px mỗi bên. | nguồn `targets.$id.tsx:97,109,182`, `recordings.$id.tsx:265,288,362` (trước sửa) |
| 3 | Topbar trang target detail bị **tràn ngang**: 2 nút Lang/Theme + 3 nút hành động vượt 394px, nút Lang bị đẩy ra `left: -6px` (mất một phần). | đo DOM: `left=-6, right=38` |
| 4 | Header detail cao 165px trên mobile do action buttons xuống 3 dòng. | đo `header.getBoundingClientRect().height = 165` |
| 5 | `bg-surface-raised` trong modal proxies là token **không tồn tại** (chỉ có `surface` / `surface-2`) → class bị bỏ qua. | `grep bg-surface-raised` → 1 match |
| 6 | Modal custom dùng `max-h-[90vh]`/`92vh` (bị thanh địa chỉ mobile che), close button `p-1`/`p-1.5` (~20px), padding cố định `p-6`. | nguồn `nodes.tsx`, `proxies.tsx`, `node-detail-modal.tsx` |
| 7 | Input/Select dùng shared UI có chiều cao 36px trên mobile (< 44px khuyến nghị). | đo DOM: input `h=36`, select `h=36` |
| 8 | Không có safe-area padding cho iPhone (home indicator), không chặn tap-highlight. | `styles.css` trước sửa |

## 2. Những gì đã chuẩn hóa

### Nền tảng (`styles.css`)
- `page-container`: lề 16px (mobile) / 24px (`sm`), gap 24px, `padding-bottom: max(1rem, env(safe-area-inset-bottom))`.
- Thêm `@utility safe-bottom`, `@utility scroll-x` (cuộn ngang + `overscroll-behavior-x: contain`).
- `-webkit-tap-highlight-color: transparent`; giữ `text-base` trên input để iOS không tự zoom.

### Áp dụng design token
- Thay `space-y-6 p-4 sm:p-6` / `p-6` bằng `page-container` ở **toàn bộ 12 trang**
  (kể cả 2 trang detail + trạng thái loading/error). Các trang giới hạn chiều rộng giữ
  `mx-auto max-w-4xl` / `max-w-7xl`.
- `Topbar`: `page-header-title` + `page-header-subtitle`.
- `KpiCard` và `overview/Kpi`: `metric-label` / `metric-value` / `metric-note`;
  `KpiCard` giữ nguyên 24→30px như cũ, còn `overview/Kpi` đổi từ 30px cố định sang
  24px trên mobile → 30px từ `sm` (đây là thay đổi có chủ đích theo token dùng chung).
  `PanelHeader`: `section-eyebrow` + `section-heading` (14px → 15/16px).

### Sửa responsive mobile
- Topbar actions: `flex-wrap` + `min-w-0`, `lg:flex-nowrap`; nút hành động trên detail
  dùng icon + nhãn `hidden sm:inline`, có `aria-label`/`title` và vùng chạm 44×44.
  → hết tràn ngang, header giảm **165px → 119px**.
- **Bố trí lại header mobile (theo feedback giao diện)**: trước đây 3 hàng
  (Menu+tiêu đề → Lang/Theme → Actions). Đổi cụm Lang/Theme dùng `display: contents`
  trên mobile để nằm chung hàng 1 với Menu+tiêu đề; cụm actions `w-full` tự xuống
  hàng 2. Từ `lg` cụm trở lại `flex` bình thường, vẫn 1 hàng. Header mobile còn
  **2 hàng** (cao ~107px), không còn chồng 3 hàng; các trang không có actions chỉ
  1 hàng (~64px).
- `Input` / `SelectTrigger` mặc định `touch-44` (44px trên mobile, 36px từ `lg`).
- Modal (`nodes`, `proxies`, `node-detail-modal`): `max-h-[calc(100dvh-2rem)]` / `92dvh`,
  `p-4 sm:p-6`, `safe-bottom`, close button 44×44 có `aria-label`, tab horizontal scroll.
- Sửa `bg-surface-raised` → `bg-surface-2`.
- Dùng `scroll-x` cho bảng `users`, `proxies` và tab của `node-detail-modal`.

## 3. Kiểm chứng

- `npm run typecheck` — pass
- `npm run lint` — 0 error / 0 warning
- `npm run build` — pass (✓ built in ~2,1s ở lần chạy cuối)
- Đo DOM tại viewport **394px** (mock API):

| Route | `page-container` padding/gap | document scrollWidth | phần tử tràn |
|-------|------------------------------|----------------------|--------------|
| `/` | 16px / 24px | 394 (= viewport) | 0 |
| `/targets` | 16px / 24px | 394 | 0 |
| `/recordings` | 16px / 24px | 394 | 0 |
| `/discovery` | 16px / 24px | 394 | 0 |
| `/targets/:id` | 16px / 24px | 394 | 0 |
| `/recordings/:id` | 16px / 24px | 394 | 0 |

- Topbar detail: 6 control đều 44×44, `overflow=0`.
- Mobile drawer (`MobileNav`) mở đúng, `document.scrollWidth = 394` (không tràn trang).

## 4. Kiểm tra riêng 6 menu ADMIN (bổ sung)

Ban đầu chỉ check được user thường vì `/api/v1/users/me` trả 502 trong chế độ mock
→ `isAdmin = false` → 6 route admin bị redirect về `/`. Đã **temporarily** mock role
`admin` trong `use-current-user.ts` (sau đó **revert lại hoàn toàn**) để kiểm chứng
đúng 6 menu: Edge Nodes, Proxies & Anti-Bot, Webhooks, Người dùng, Hướng dẫn, Cài đặt.

### Lỗi admin chỉ phát hiện khi đăng nhập admin

| Route | Vấn đề | Fix |
|-------|--------|-----|
| `/nodes` | Header card `flex items-start justify-between` → nhóm 5 nút hành động tràn tới `right=448` (viewport 390); 12 vùng chạm 28px/16px | chồng dọc trên mobile, `flex-wrap`, 44×44 + `aria-label` cho mọi nút (kể cả nút editSlots/save/cancel) |
| `/proxies` | Nút "Thêm Proxy ngay" cao 36px | `touch-44` |
| `/users` | Topbar 165px do 2 nút hành động xuống dòng | icon-only trên mobile + `aria-label` → 119px |
| `/guide` | **`page-container mx-auto max-w-7xl` rộng 527px trong viewport 390px**: `mx-auto` trên flex-child làm mất `stretch`, width theo max-content; kéo theo 47 phần tử tràn | thêm `width:100%; min-width:0` vào `@utility page-container` (fix hệ thống), `w-full` cho các wrapper `max-w-*`; TabsTrigger 44px |
| `/settings` | Chưa tràn, nhưng wrapper `max-w-4xl` có cùng rủi ro như `/guide` | `w-full` phòng ngừa |

### Modal/admin dialog tại 390px

- Setup modal `/nodes`: 358px, padding 16px, `max-h = 812px` (= `100dvh-2rem`), close 44×44, tab platform cuộn ngang và cao 44px.
- Node detail modal: `max-h = 776px` (`92dvh`), close 44×44, 3 tab (22px → 44px).
- Add Proxy modal: 358px, padding 16px, các nút 44×44, token `bg-surface-raised` → `bg-surface-2`.
- User / Webhook dialog: 340px, `p-4 sm:p-6` (đổi từ `p-6`), `max-h=812px`, scroll nội bộ, không tràn.

### Kết quả cuối (viewport 390px, role admin)

| Route | padding/gap | scrollWidth | phần tử tràn | vùng chạm <44px (không có `touch-expand`) |
|-------|-------------|-------------|--------------|------------------------------------------|
| `/nodes` | 16px / 24px | 390 | 0 | 0 (3 nút tên node có `touch-expand` → vùng chạm thực ~44px) |
| `/proxies` | 16px / 24px | 390 | 0 | 0 |
| `/webhooks` | 16px / 24px | 390 | 0 | 0 |
| `/users` | 16px / 24px | 390 | 0 | 0 |
| `/guide` | 16px / 24px | 390 | 0 | 0 |
| `/settings` | 16px / 24px | 390 | 0 | 0 |

### Bố trí header sau khi chỉnh (390px / 1200px)

| Nhóm | Trang | Hàng điều khiển | Chiều cao header |
|------|-------|-----------------|------------------|
| Mobile | `/`, `/targets`, `/recordings`, detail pages | `[8, 58]` (2 hàng) | 107–112px |
| Mobile | `/nodes`, `/proxies`, `/webhooks`, `/users` (admin) | `[8, 58]` (2 hàng) | 107–111px |
| Mobile | `/discovery`, `/guide`, `/settings` (không có actions) | `[10]` (1 hàng) | 64px |
| Desktop | `/nodes` @1200px | `[22, 24]` (1 hàng) | 80px |

Tất cả: `scrollWidth = viewport`, `over = 0`.

`typecheck`, `lint`, `build` đều pass sau khi revert mock admin.
