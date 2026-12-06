"""Ước lượng số request/ngày của StreamKeeper để quyết định Free vs Paid Workers.

Script CHỈ ĐỌC, chạy thẳng trong container api của VPS (không cần sửa code,
không ghi DB). Chạy:

  COMPOSE="docker compose -f docker/docker-compose.sqlite.yml -f docker/docker-compose.sqlite.prod.yml"
  $COMPOSE exec -T api python - < scripts/count_requests.py

Nguồn số liệu:
  1) SQLite: recording_files.segment_count / duration_seconds / format -> số
     request media cho mỗi lần xem đầy đủ (1 manifest + N segment cho HLS).
  2) Tuỳ chọn: Prometheus /metrics (streamkeeper_http_requests_total) lấy mẫu
     2 lần để suy ra tốc độ request FastAPI thực tế. Đặt env METRICS_URL và
     (nếu /metrics cần token) METRICS_TOKEN, SAMPLE_SECONDS (mặc định 60).

Lưu ý: số từ DB là ƯỚC LƯỢNG theo số người xem (VIEWERS). Con số chính xác
100% chỉ có được từ Cloudflare Analytics sau khi đã đưa FE/proxy lên CF.
Gateway Pingora hiện tự serve segment từ cache nên các request đó KHÔNG xuất
hiện trong /metrics của FastAPI — đừng dùng /metrics làm số duy nhất.

Biến môi trường (tất cả đều tuỳ chọn):
  DB_PATH=/data/streamkeeper/streamkeeper.db
  VIEWERS=1                 # số người xem trung bình / recording
  API_REQ_PER_MIN=0         # request API nền khi dashboard mở (SSE + query)
  METRICS_URL=...           # vd http://127.0.0.1:8000/metrics
  METRICS_TOKEN=...         # nếu /metrics yêu cầu Bearer
  SAMPLE_SECONDS=60
"""
from __future__ import annotations

import math
import os
import sqlite3
import time
import urllib.parse
import urllib.request
from datetime import datetime, timezone

FREE_DAILY_LIMIT = 100_000
DB_PATH = os.environ.get("DB_PATH", "/data/streamkeeper/streamkeeper.db")
VIEWERS = max(0, int(os.environ.get("VIEWERS", "1")))
API_REQ_PER_MIN = max(0, int(os.environ.get("API_REQ_PER_MIN", "0")))
SAMPLE_SECONDS = max(5, int(os.environ.get("SAMPLE_SECONDS", "60")))
METRICS_URL = os.environ.get("METRICS_URL", "").strip()
METRICS_TOKEN = os.environ.get("METRICS_TOKEN", "").strip()


def fmt(n: float) -> str:
    return f"{n:,.0f}"


def verdict(total: float) -> str:
    if total <= FREE_DAILY_LIMIT * 0.7:
        return "PASS  (du du, < 70% gioi han Free)"
    if total <= FREE_DAILY_LIMIT:
        return "WARN  (con du nhung sat gioi han Free)"
    return "FAIL  (vuot gioi han Free -> can Workers Paid)"


def db_rows(conn: sqlite3.Connection, since: str) -> list[tuple[str, int, int, float]]:
    """(format, so file, tong segment, tong duration) trong khung thoi gian."""
    sql = """
        SELECT format,
               COUNT(*),
               COALESCE(SUM(segment_count), 0),
               COALESCE(SUM(duration_seconds), 0)
        FROM recording_files
        WHERE state = 'active'
          AND datetime(created_at) >= datetime('now', ?)
        GROUP BY format
    """
    return [(r[0], r[1], int(r[2]), float(r[3])) for r in conn.execute(sql, (since,))]


def estimate(rows: list[tuple[str, int, int, float]], viewers: int) -> tuple[float, float]:
    """Tra ve (media_requests, api_requests) cho khung thoi gian.

    `segments` la TONG segment cua NHOM file -> khong duoc nhan them `files`.
    HLS/file: 1 manifest + segment cua file + thumbnail + storyboard.
    MP4/file: ~4 Range request + thumbnail + storyboard.
    """
    media = 0.0
    api = 0.0
    for _fmt, files, segments, duration in rows:
        if _fmt == "hls":
            seg = segments if segments > 0 else math.ceil(duration / 20)
            media += viewers * (seg + 3 * files)  # manifest + thumbnail + storyboard
        else:
            media += viewers * (6 * files)  # MP4 khong co segment .ts (~4 Range + thumb + vtt)
        api += viewers * files  # 1x GET /playback (co Bearer) / nguoi xem
    return media, api


def read_metrics_total() -> float | None:
    if not METRICS_URL:
        return None
    parsed = urllib.parse.urlparse(METRICS_URL)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ValueError(f"Unsupported METRICS_URL scheme: {parsed.scheme!r}")
    req = urllib.request.Request(METRICS_URL)
    if METRICS_TOKEN:
        req.add_header("Authorization", f"Bearer {METRICS_TOKEN}")
    with urllib.request.urlopen(req, timeout=10) as resp:
        text = resp.read().decode("utf-8", "replace")
    total = 0.0
    for line in text.splitlines():
        if line.startswith("streamkeeper_http_requests_total{"):
            try:
                total += float(line.rsplit(" ", 1)[1])
            except (ValueError, IndexError):
                pass
    return total


def main() -> None:
    print("=" * 68)
    print(f"StreamKeeper request count - {datetime.now(timezone.utc).isoformat(timespec='seconds')}")
    print(f"DB: {DB_PATH} | viewers/recording: {VIEWERS} | API background: {API_REQ_PER_MIN}/phut")
    print("=" * 68)

    conn = sqlite3.connect(f"file:{DB_PATH}?mode=ro", uri=True)
    try:
        for label, since, days in (("24h", "-1 day", 1), ("7d", "-7 days", 7), ("30d", "-30 days", 30)):
            rows = db_rows(conn, since)
            media, api_playback = estimate(rows, VIEWERS)
            api_bg = API_REQ_PER_MIN * 60 * 24 * days
            total = media + api_playback + api_bg
            per_day = total / days
            print(f"\n--- {label} ---")
            print(f"  recordings: {fmt(sum(r[1] for r in rows))}  "
                  f"segments: {fmt(sum(r[2] for r in rows))}  "
                  f"duration: {fmt(sum(r[3] for r in rows) / 3600)}h")
            for _fmt, files, seg, dur in rows:
                print(f"    {_fmt:<5} files={fmt(files):>7} segments={fmt(seg):>8} duration={dur/3600:>7.1f}h")
            print(f"  uoc luong media+playback: {fmt(media + api_playback):>10}")
            print(f"  uoc luong API background: {fmt(api_bg):>10}")
            print(f"  TONG: {fmt(total):>10}  ->  {fmt(per_day):>10} req/ngay")
            if days == 1:
                print(f"  Free plan (100.000/ngay): {verdict(total)}")
            else:
                print(f"  Free plan (100.000/ngay): {verdict(per_day)}")
    finally:
        conn.close()

    if METRICS_URL:
        print("\n--- Mau Prometheus /metrics (chi FastAPI, KHONG gom cache cua Pingora) ---")
        try:
            before = read_metrics_total()
            if before is not None:
                print(f"  samples: {SAMPLE_SECONDS}s ...")
                time.sleep(SAMPLE_SECONDS)
                after = read_metrics_total()
                if after is not None:
                    rate = (after - before) / SAMPLE_SECONDS
                    daily = rate * 86400
                    print(f"  streamkeeper_http_requests_total: {fmt(before)} -> {fmt(after)}")
                    print(f"  ty le: {rate:.2f} req/s  ->  {fmt(daily)} req/ngay (fastapi)")
                    print("  Luu y: cong them media do Pingora serve truc tiep de ra tong that.")
        except Exception as exc:  # noqa: BLE001 - script chuan doan, khong lam crash VPS
            print(f"  Khong doc duoc /metrics: {exc}")

    print("\nGhi chu: de so sanh voi CF su dung Cloudflare Analytics (Workers/Pages) sau khi deploy.")
    print("Neu dung Workers Routes bypass (/api/* va /media/* gan Worker = None), so Worker")
    print("invocation cho API va media la 0 (chi tinh cho SPA navigation khong khop asset).")


if __name__ == "__main__":
    main()
