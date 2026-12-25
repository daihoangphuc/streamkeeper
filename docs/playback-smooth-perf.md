# Smooth Recording Playback — Số đo before/after (harness mô phỏng)

[Sinh tự động từ perf_harness/. Số đo THẬT trên máy dev, điều kiện MÔ PHỎNG
(loopback + latency/bandwidth nhân tạo) — KHÔNG phải số production VPS.]

## Điều kiện đo

- Before (baseline): `d399384f62c68b61bc4d2a9f978a1ba9448a7a4c`
- After: `c94e7338cb298c96423ac67092d13036b127014f`
- Fake Bot API: latency 150ms, bandwidth 8 Mbps/connection.
- Media: HLS thật do ffmpeg sinh (480s, 60 segment ~1.67MB). 1 run/label.
- HTTP harness (b1_smoke) + browser chromium headless thật (b2b_browser, hls.js mirror config app;
  proxy cục bộ bắt chước worker.ts thêm x-sk-progressive).

## 1. HTTP pipeline (B2a)

| Metric | before | after |
|---|---|---|
| S1 manifest (ms) | 875.8 | 850.2 |
| S2 cold first-seg TTFB (ms) | 416.7 | 422.1 |
| S3 deep-seek TTFB (ms) | 525.7 | 530.1 |
| S4 join B TTFB (ms) | 1590.5 | 9.1 |
| S4 bot downloads | 1 | 1 |
| S5 abort->reget TTFB (ms) | TREO (timeout) | 245.0 |
| S6 warm TTFB (ms) | 13.5 | 14.8 |
| API peak RSS tree (MB) | 120.2 | 120.4 |

## 2. Browser thật (B2b, chromium headless)

| Metric | before | after |
|---|---|---|
| First-frame (ms) | 1932 | 1675.6 |
| Stall count | 0 | 0 |
| Long tasks count | 0 | 1 |
| Long tasks total (ms) | 0 | 57 |
| Cold seek ~320s (ms) | TREO (timeout 45s) | 2776.4 |

## 3. Diễn giải

- **F1 (leak khoá khi client abort)**: before S5 abort->reget TREO (timeout); browser before
  cold-seek cũng treo 45s (không resume). After hoàn tất (S5 ~245ms, cold-seek ~2.8s).
  Tái hiện finding 1 ở cả HTTP lẫn browser thật (cơ chế browser suy từ triệu chứng + B2a S5).
- **F3 (join download cùng key)**: S4 request thứ 2 — before chờ ~1590ms, after join ~9ms (~175x).
- First-frame / stall normal-play: tương đương (đường single-request không đổi).
- Long-tasks: KHÔNG so sánh trực tiếp được ở đây vì before cold-seek treo (ít hoạt động hơn);
  finding 11 (demux worker off-main-thread) verify ở bước C.
- RAM API (đo cả cây process): ~120MB cả hai.

## 4. Còn lại

- Verify browser desktop + mobile thủ công (bước C).
- Deploy VPS + đo số production thật (bước D) — bảng trên là simulated.
- Tuning (bước E) chỉ khi có số đo chứng minh.
