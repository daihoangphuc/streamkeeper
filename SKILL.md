# SKILL: Thiết kế & Xây dựng Frontend

> Bộ quy tắc thiết kế và xây dựng giao diện frontend chất lượng cao.
> Stack mặc định: Next.js (App Router) + React + Tailwind CSS + shadcn/ui + TypeScript.

---

## 1. Hệ thống màu sắc (Color System)

**Luôn dùng đúng 3–5 màu tổng cộng:**
- 1 màu thương hiệu chính (primary), phù hợp với yêu cầu thiết kế
- 2–3 màu trung tính (trắng, xám, off-white, biến thể đen)
- 1–2 màu nhấn (accent)
- KHÔNG BAO GIỜ vượt quá 5 màu nếu không được yêu cầu rõ ràng
- KHÔNG dùng tím/violet làm màu chủ đạo trừ khi được yêu cầu
- Nếu đổi màu nền của một component, BẮT BUỘC đổi màu chữ tương ứng để đảm bảo độ tương phản

**Quy tắc gradient:**
- Tránh gradient hoàn toàn trừ khi được yêu cầu — ưu tiên màu phẳng (solid)
- Nếu cần gradient: chỉ dùng làm điểm nhấn phụ, không dùng cho phần tử chính
- Dùng màu tương đồng: blue→teal, purple→pink, orange→red
- KHÔNG trộn nhiệt độ màu đối lập: pink→green, orange→blue, red→cyan
- Tối đa 2–3 điểm dừng màu (color stops)

## 2. Typography

**Tối đa 2 font family:**
- 1 font cho tiêu đề (có thể dùng nhiều weight) + 1 font cho nội dung
- Line-height 1.4–1.6 cho body text (`leading-relaxed` hoặc `leading-6`)
- KHÔNG dùng font trang trí cho body text, không dùng font nhỏ hơn 14px

**Cài font trong Next.js (next/font/google):**
```tsx
// layout.tsx
import { Geist, Geist_Mono } from 'next/font/google'
const _geistSans = Geist({ subsets: ['latin'] })
const _geistMono = Geist_Mono({ subsets: ['latin'] })
```
```css
/* globals.css — Tailwind v4 */
@import 'tailwindcss';
@theme inline {
  --font-sans: 'Geist', 'Geist Fallback';
  --font-mono: 'Geist Mono', 'Geist Mono Fallback';
}
```
- Áp dụng font qua class `font-sans`, `font-serif`, `font-mono` trong code

## 3. Bố cục (Layout)

**Mobile-first, sau đó nâng cấp cho màn hình lớn.**

Thứ tự ưu tiên phương pháp layout:
1. **Flexbox** cho hầu hết layout: `flex items-center justify-between`
2. **CSS Grid** chỉ cho layout 2 chiều phức tạp: `grid grid-cols-3 gap-4`
3. KHÔNG dùng float hoặc absolute positioning trừ khi thật sự cần

## 4. Quy tắc Tailwind

- Ưu tiên spacing scale chuẩn: ✅ `p-4`, `mx-2`, `py-6` — ❌ `p-[16px]`, `mx-[8px]`
- Dùng `gap-*` cho khoảng cách giữa các phần tử: `gap-4`, `gap-x-2`, `gap-y-6`
- Dùng class ngữ nghĩa: `items-center`, `justify-between`, `text-center`
- Dùng responsive prefix: `md:grid-cols-2`, `lg:text-xl`
- Dùng `text-balance` / `text-pretty` cho tiêu đề và copy quan trọng
- KHÔNG trộn margin/padding với gap trên cùng một phần tử
- KHÔNG dùng class `space-*` để tạo khoảng cách

**Phân biệt phiên bản Tailwind:**
- v4 (mặc định dự án mới): không có `tailwind.config.js`, dùng `@import "tailwindcss"` + `@theme { ... }` trong `globals.css`
- v3: cấu hình trong `tailwind.config.js` (`theme.extend`), dùng `@tailwind base/components/utilities`

## 5. Design Token ngữ nghĩa

- Định nghĩa toàn bộ token trong `globals.css` (`--background`, `--foreground`, `--primary`, `--secondary`, `--muted`, `--accent`, `--border`, `--radius`, ...)
- Dùng token thay vì màu trực tiếp: ✅ `bg-background`, `text-foreground` — ❌ `text-white`, `bg-black`
- Có thể thêm token mới khi phù hợp với design brief
- LUÔN thêm class màu nền vào thẻ `<html>` trong `layout.tsx` gốc: `<html className="bg-background">`

## 6. Hình ảnh & Icon

- Dùng hình ảnh thật để tạo giao diện hấp dẫn — KHÔNG để placeholder
- KHÔNG tạo hình trừu tượng làm filler (vòng tròn gradient, blob mờ...)
- KHÔNG tự vẽ SVG phức tạp; với bản đồ địa lý luôn dùng thư viện (react-simple-maps, Leaflet, Mapbox)
- KHÔNG dùng emoji thay icon — dùng bộ icon nhất quán (vd: lucide-react)
- Kích thước icon nhất quán: 16px, 20px hoặc 24px
- Luôn có `alt` cho hình ảnh (trừ hình trang trí)
- Đặt `crossOrigin="anonymous"` cho `new Image()` khi vẽ lên `<canvas>`

## 7. Cấu trúc Component

- Tách code thành nhiều component — không dồn tất cả vào một `page.tsx` lớn
- `page.tsx` chỉ import và compose các component
- Ưu tiên tái sử dụng component có sẵn trong `components/ui/*` (shadcn/ui)
- Thêm component shadcn qua CLI thay vì viết lại từ đầu

## 8. Dữ liệu & State

- Dùng **SWR** cho data fetching, caching và state đồng bộ giữa các component
- KHÔNG fetch trong `useEffect` — truyền data từ RSC xuống hoặc dùng SWR
- Ưu tiên Server Components; chỉ dùng `"use client"` khi cần tương tác
- Next.js 16: `params`, `searchParams`, `headers`, `cookies` phải được `await`

## 9. HTML ngữ nghĩa & Accessibility

- Dùng thẻ ngữ nghĩa: `main`, `header`, `nav`, `section`, `footer`
- Dùng đúng ARIA role/attribute
- Dùng class `sr-only` cho text chỉ dành cho screen reader
- Đảm bảo độ tương phản màu chữ/nền đạt chuẩn

## 10. JSX — Quy tắc escape

- Ký tự đặc biệt `< > { }` phải nằm trong chuỗi: `<div>{'1 + 1 < 3'}</div>`
- Dấu nháy đơn trong text JSX: dùng `&apos;` hoặc bọc trong `{"..."}`
  - ❌ `<p>We'd love to help</p>`
  - ✅ `<p>We&apos;d love to help</p>` hoặc `<p>{"We'd love to help"}</p>`

## 11. Form & Input

- Xử lý Enter-to-submit phải tính đến IME tiếng CJK: không submit khi
  `event.nativeEvent.isComposing === true` hoặc `e.keyCode === 229` (Safari)
- Validate và sanitize input; hiển thị lỗi rõ ràng

## 12. SEO & Metadata

- Cập nhật `metadata` trong `layout.tsx` (title, description) theo nội dung app
- Cấu hình `viewport` (theme-color, userScalable...) khi phù hợp

## 13. Quy trình làm việc khuyến nghị

1. **Lấy cảm hứng thiết kế trước** — xác định palette, typography, mood trước khi code
2. **Khảo sát codebase** — tìm component/pattern/token có sẵn để tái sử dụng
3. **Dựng UI trước, backend sau** — scaffold trang trước, sau đó nối data/auth
4. **Cài dependency trước khi import**
5. **Kiểm tra trên trình duyệt thật** — compile thành công ≠ chạy đúng; kiểm tra layout, tương tác, responsive
6. **Nguyên tắc cuối cùng:** Ship sản phẩm thú vị thay vì nhàm chán — nhưng không bao giờ xấu.

## 14. Checklist trước khi hoàn thành

- [ ] Tối đa 5 màu, 2 font
- [ ] Dùng design token, không hardcode màu
- [ ] Mobile-first, responsive đầy đủ
- [ ] Không placeholder image, không emoji-icon
- [ ] HTML ngữ nghĩa + ARIA + alt text
- [ ] Component được tách hợp lý
- [ ] Metadata/SEO đã cập nhật
- [ ] Đã kiểm tra trực quan trên trình duyệt
