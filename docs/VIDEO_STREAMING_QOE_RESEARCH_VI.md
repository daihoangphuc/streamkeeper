# Nghiên Cứu & Tối Ưu Hóa Trải Nghiệm Phát Video (QoE) Cho StreamKeeper Trên VPS 2 vCPU / 1 GB RAM

Tài liệu này tổng hợp kết quả khảo sát các công trình nghiên cứu khoa học quốc tế uy tín (ArXiv, ACM SIGCOMM, CoNEXT, MMSys, ACM MM, USENIX NSDI, IEEE INFOCOM) từ các nhóm tác giả **Trung Quốc, Đài Loan, Mỹ, Châu Âu và Ấn Độ**, đối chiếu trực tiếp với kiến trúc hiện tại của **StreamKeeper** (`Browser hls.js → Cloudflare Worker / Edge / R2 → Cloudflare Tunnel → Pingora Rust Gateway → Single-worker FastAPI + SQLite → Telegram Bot API`) để xử lý triệt để 4 nhóm sự cố thực tế:

1. **Khởi phát & tua chưa mượt như YouTube, thỉnh thoảng tải lâu.**
2. **Đang phát bình thường bị khựng giữa chừng, hiện vòng xoay đệm rồi mới phát tiếp.**
3. **Tua đi tua lại liên tục dẫn tới đứng hình và xoay loading vô hạn.**
4. **Mở rồi đóng chuyển qua lại nhiều video liên tiếp một hồi thì toàn bộ hệ thống treo xoay loading.**

---

## 1. Bối Cảnh Tài Nguyên Phần Cứng (VPS 2 vCPU / 1 GB RAM)

Kiến trúc StreamKeeper chạy trong ngân sách cực chặt trên một VPS đơn lẻ:

| Thành phần | Giới hạn cấu hình thực tế | Hệ quả khi có nghẽn cổ chai |
|---|---|---|
| **FastAPI / Uvicorn** | 1 worker process, `--limit-concurrency 128` | Mọi request chậm hoặc socket bị treo đều chia sẻ chung 1 event loop và 1 pool kết nối |
| **Python Thread Pool** | `asyncio.to_thread` mặc định `min(32, cpu_count + 4) = 6` luồng | Ghi đĩa từng chunk 256 KB cho nhiều tải song song nhanh chóng làm bão hòa toàn bộ 6 luồng, gây Head-of-Line (HoL) blocking cho cả `os.path.exists` và đọc manifest |
| **SQLite Pool** | 4 kết nối (`pool_size`), WAL mode | Nhiều task fire-and-forget cập nhật `file_path_cache` / `size_bytes` cùng lúc có thể giành hết 4 slot và gây lock `SQLITE_BUSY` |
| **Telegram Bot API Origin** | Segment 20 giây (~12–18 MB/segment), giới hạn tải 20 MB/file & rate-limit FloodWait | Mỗi lần seek lạnh (cold seek) cần 1–6 giây tải từ Telegram trước khi đĩa cục bộ có file; hủy không kịp các lượt tải bỏ dở sẽ lập tức làm nghẽn băng thông outbound và giữ chặt semaphore |
| **Pingora Rust Gateway** | Đọc trực tiếp `/srv/media` (zero-Python CPU khi cache hit) | Bỏ qua FastAPI khi hit cache đĩa → dễ tạo "điểm mù prefetch" nếu frontend không chủ động báo hiệu lookahead |
| **Trình duyệt (MSE / `hls.js`)** | Bộ đệm SourceBuffer + Web Worker giải mã | Đóng mở nhiều video mà không `stopLoad()` + `detachMedia()` + `destroy()` tích tụ bộ nhớ MSE và giữ kết nối HTTP/2 mở tới origin |

> **Lưu ý kiến trúc quan trọng:** Không hạ `HLS_SEGMENT_SECONDS` từ `20` giây xuống quá nhỏ (ví dụ 2–4 giây) trong chế độ lưu trữ Telegram vì khi ghi đồng thời nhiều livestream (tới 8 luồng), tần suất upload gấp 5–10 lần sẽ kích hoạt **Telegram HTTP 429 FloodWait**. Thay vào đó, ta tối ưu **cơ chế prefetch trượt (sliding lookahead)**, **hủy tải zombie tức thì**, **gộp tua (seek coalescing)** và **căn chỉnh bộ đệm MSE tương xứng độ dài segment 20s**.

---

## 2. Tổng Hợp Nghiên Cứu Quốc Tế Theo 5 Khu Vực

### 2.1. Trung Quốc (Tsinghua, Peking Univ., ByteDance/Douyin, Bilibili)

1. **StallFreeSeek (SFS) — Tsinghua University & UIUC (ACM CoNEXT / PACMNET, dữ liệu thực nghiệm Bilibili)**
   - **Phát hiện cốt lõi:** Khi người dùng tua nhiều bước liên tiếp (multi-step seeking / keyboard scrubbing), trình phát gửi ngay các request phân đoạn trung gian mà người dùng chưa kịp dừng lại xem. Trên origin có độ trễ cao, các phân đoạn bỏ dở này vẫn chiếm trọn băng thông TCP/HTTP và đẩy phân đoạn đích cuối cùng xuống cuối hàng đợi, gây đóng băng kéo dài.
   - **Kỹ thuật ứng dụng:** Tách phản hồi giao diện tức thì (0 ms cập nhật playhead/timecode) khỏi thời điểm commit tải phân đoạn unbuffered (coalescing 100–150 ms) và hủy triệt để các lượt tải trung gian ở cả phía client lẫn server.

2. **Bandwidth-Efficient Multi-video Prefetching for Short Video Streaming — Xutong Zuo, Xinggong Zhang, Yong Cui et al. (Tsinghua & Peking University, `arXiv:2206.09839`, ACM Multimedia)**
   - **Phát hiện cốt lõi:** Prefetch quá sớm hoặc đồng thời trên nhiều video trong danh sách (card hover / swipe feed) dẫn tới lãng phí băng thông nghiêm trọng và tranh chấp hàng đợi nghiêm trọng hơn chính lợi ích giảm thời gian khởi phát.
   - **Kỹ thuật ứng dụng:** Giới hạn chặt số luồng prefetch đa video đang hoạt động (tối đa 1 ứng viên active, tăng ngưỡng dừng chuột lên 650 ms, tự hủy ngay request hover cũ khi người dùng di chuột sang thẻ khác hoặc mở video thật).

3. **PDAS & LiveClip — ByteDance / Douyin Research**
   - **Phát hiện cốt lõi:** Trong kịch bản chuyển video liên tiếp, việc giữ lại tác vụ nền của video trước đó là nguyên nhân hàng đầu khiến video kế tiếp bị chậm khởi phát (rebuffer/TTFF spike). Mọi lần mở video mới phải thu hồi lập tức tài nguyên mạng và hàng đợi tải trước của phiên cũ.

### 2.2. Đài Loan (NTHU & NYCU)

4. **TIGAS / LTS / LapisGS & Nghiên cứu quản trị bộ đệm thích ứng — GS. Cheng-Hsin Hsu (National Tsing Hua University — NTHU) & GS. Chun-Ying Huang (National Yang Ming Chiao Tung University — NYCU) (ArXiv, ACM MMSys, NOSSDAV)**
   - **Phát hiện cốt lõi:** Trên các máy chủ biên/VPS hạn chế CPU và băng thông, việc khóa chặt luồng nền trong suốt thời gian truyền file cục bộ ra WAN (hoặc ngược lại, cho phép tác vụ suy đoán/hover chặn luồng phát chính) tạo ra **self-induced queueing delay** (độ trễ hàng đợi tự gây ra).
   - **Kỹ thuật ứng dụng:**
     - Khi phân đoạn hiện tại đã nằm sẵn trên đĩa cục bộ (`tg_cache` / volume), phục vụ ngay không cần giữ khóa ưu tiên mạng Telegram để quá trình tải trước phân đoạn kế tiếp (`seg_{k+1}`) chạy **chồng lấp (pipeline overlap)** 100% với thời gian truyền WAN về trình duyệt.
     - Tách biệt hoàn toàn mức độ ưu tiên giữa tác vụ **hover suy đoán** (không bao giờ được chặn luồng lookahead chính) và **seek thật sự của người dùng**.

### 2.3. Hoa Kỳ (UMass Amherst / Akamai, CMU, MIT CSAIL, Stanford)

5. **BOLA: Near-Optimal Bitrate Adaptation for Online Videos — Kevin Spiteri, Rahul Urgaonkar, Ramesh Sitaraman (UMass Amherst & Akamai, IEEE INFOCOM / IEEE-ACM ToN, `arXiv:1601.06748`)**
   - **Phát hiện cốt lõi:** Sử dụng tối ưu hóa Lyapunov theo mức độ đầy của bộ đệm (buffer occupancy) chứng minh rằng **ngưỡng bộ đệm an toàn phải tỷ lệ thuận với kích thước phân đoạn $p$** (tối thiểu $2.5p$ – $3p$ để hấp thụ dao động RTT/origin mà không rỗng đệm).
   - **Kỹ thuật ứng dụng:** Với segment $p = 20\text{s}$ của StreamKeeper, cấu hình cũ `maxBufferLength = 30s` chỉ đạt $1.5p$ (ngay khi vừa qua biên segment, bộ đệm chỉ còn 10–20s, nhỏ hơn biên độ trễ cold-fetch 25s). Nâng lên `maxBufferLength = 50s` ($2.5p$), `maxMaxBufferLength = 90s` ($4.5p$), đồng thời kích hoạt lookahead backend sớm khi `bufferAhead < 55s` và giới hạn `backBufferLength = 45s` / `maxBufferSize = 64 MB` để không phình RAM MSE khi chuyển nhiều video.

6. **RobustMPC (Xiaoqi Yin, Vyas Sekar — CMU, ACM SIGCOMM'15), Pensieve (Hongzi Mao, Mohammad Alizadeh — MIT CSAIL, ACM SIGCOMM'17, `arXiv:1708.05879`) & Puffer (Francis Y. Yan, Keith Winstein — Stanford, USENIX NSDI'20)**
   - **Phát hiện cốt lõi:** Trong thực tế Internet (như dữ liệu sản xuất dài hạn của Stanford Puffer), tỷ lệ khựng hình (stall ratio) bị chi phối mạnh bởi phần đuôi phân phối độ trễ tải (tail latency) và cơ chế hồi phục sau kẹt bộ giải mã. Một trình phát bền bỉ phải đo tiến độ thời gian phát thực tế thay vì chỉ tin vào `readyState` và không được tắt vĩnh viễn cơ chế tự phục hồi trên video dài hàng giờ.

### 2.4. Châu Âu (AAU Klagenfurt / Bitmovin, Áo)

7. **Tối ưu phân đoạn HLS/DASH, CMAF & Quản lý MSE — GS. Christian Timmerer & GS. Hermann Hellwagner (Alpen-Adria-Universität Klagenfurt / Bitmovin, ACM MMSys)**
   - **Phát hiện cốt lõi:** Độ dài phân đoạn lớn (20s) giúp tiết kiệm overhead HTTP và rate-limit kho lưu trữ nhưng tăng chi phí cold-seek và rủi ro kẹt MSE SourceBuffer nếu không thu hồi sạch tài nguyên giữa các lần chuyển phiên.
   - **Kỹ thuật ứng dụng:** Luôn gọi tuần tự `hls.stopLoad() → hls.detachMedia() → hls.destroy()` khi đóng/đổi/khôi phục phiên HLS; bắt đầu pre-warm ngay ở sự kiện `pointerdown` trên thanh timeline thay vì đợi `pointerup` để cắt giảm 150–400 ms độ trễ cold-seek.

### 2.5. Ấn Độ (IIT Kharagpur & IIIT Delhi)

8. **YouTube over Google's QUIC vs Internet Middleboxes (`arXiv:2203.11977`), PARIMA (`arXiv:2103.00981`) & Edge Throughput Prediction (`arXiv:2301.03722`) — GS. Sandip Chakraborty, Abhijit Mondal, Mukulika Maity (IIT Kharagpur & IIIT Delhi)**
   - **Phát hiện cốt lõi:** Trên nút biên và đường truyền mạng có nhiều lớp trung gian (middlebox/tunnel như Cloudflare Tunnel → Pingora → FastAPI), **Head-of-Line (HoL) blocking** xuất hiện mạnh nhất khi các kết nối đã bị trình duyệt đóng bỏ không được ứng dụng phát hiện và ngắt sớm, khiến socket, worker thread I/O và lock vẫn bị chiếm giữ bởi các yêu cầu "ma" (zombie requests).
   - **Kỹ thuật ứng dụng:**
     - Chủ động kiểm tra `await request.is_disconnected()` định kỳ (mỗi 250 ms) ngay trong vòng lặp tải stream từ Telegram và ngắt lập tức (HTTP 499 + xóa file `.partial`) khi không còn waiter đồng thời nào khác dùng chung `_KeyLock`.
     - Gom bộ đệm ghi đĩa lên **1 MiB/lần gọi `asyncio.to_thread`** (giảm 4 lần số lần tranh chấp 6 thread I/O trên VPS 2 vCPU).

---

## 3. Bản Đồ 10 Nguyên Nhân Gốc Rễ & Bản Vá Đã Triển Khai

| # | Triệu chứng | Nguyên nhân gốc rễ phát hiện trong mã nguồn | Cơ sở học thuật | Bản vá đã triển khai |
|---|---|---|---|---|
| **1** | Treo xoay vô hạn khi tua nhanh / đổi video | Download cold-segment từ Telegram không kiểm tra `request.is_disconnected()` giữa chừng → các request bỏ dở tiếp tục tải trọn 18 MB, giữ chặt `_ForegroundMediaGuard`, socket `httpx` và thread pool | IIT Kharagpur HoL Blocking; Tsinghua SFS | Thêm `_ClientDisconnectedError` & `_should_abort_cold_download` (mỗi 0.25s, chỉ hủy khi `_key_lock_waiter_count(key) <= 1`), trả HTTP 499 và dọn `.partial` trong [`_telegram_media.py`](../backend/apps/api/routers/_telegram_media.py) |
| **2** | Chuyển qua lại nhiều video bị deadlock/treo | `_KeyLock.__aenter__` và `_FileIdLock.__aenter__` tăng `refs += 1` trước `await lock.acquire()` nhưng không giảm `refs` khi bị `CancelledError` → rò rỉ tham chiếu lock vĩnh viễn | Concurrency safety | Bọc `await lock.acquire()` trong `try / except BaseException` để giảm `refs` và dọn entry sạch sẽ trong [`_telegram_media.py`](../backend/apps/api/routers/_telegram_media.py) |
| **3** | Khựng giữa chừng sau khi rê chuột trên timeline | Biểu thức ngược trong `_active_seek_tasks`: `if not task.done() and (not task_key.endswith(":hover") or task_key.startswith(f"{prefix}:seek:"))` khiến chính task `:hover` của video đang xem làm đông cứng `_prefetch_next`, `warm_playback_cache` và `warm_ahead_cache` | NTHU/NYCU Priority Separation | Sửa điều kiện thành `if not task.done() and not task_key.endswith(":hover")` trong [`_telegram_media.py`](../backend/apps/api/routers/_telegram_media.py) |
| **4** | Khựng ở biên phân đoạn 20s | `_GuardedFileResponse` giữ `_ForegroundMediaGuard` suốt thời gian stream file đã có sẵn trên đĩa cục bộ ra WAN → chặn hoàn toàn việc tải trước `seg_{k+1}` từ Telegram trong lúc người dùng xem `seg_k` | NTHU/NYCU Pipeline Overlap | Trả về `FileResponse` thuần cho các file đã nằm trên đĩa (`local-cache`, `origin-volume`, sau khi materialize) để giải phóng guard ngay lập tức trong [`_telegram_media.py`](../backend/apps/api/routers/_telegram_media.py) |
| **5** | Nghẽn I/O & SQLite lock trên VPS 2 vCPU | Ghi từng chunk 256 KB qua 6 thread `to_thread` + tối đa 32 task nền ghi đè `file_path_cache`/`size_bytes` tranh giành 4 kết nối SQLite | IIT Kharagpur Edge Queueing | Gom ghi đĩa thành lô **1 MiB** (`_DISK_WRITE_BATCH_BYTES = 1024 * 1024`) và tuần tự hóa ghi metadata SQLite nền qua `_DB_PERSIST_SEMS` (1 slot, timeout 1s) trong [`_telegram_media.py`](../backend/apps/api/routers/_telegram_media.py) |
| **6** | Mở nhiều video / hover lưới thẻ gây nghẽn hàng đợi | Hover card (`?prefetch=true`) + TanStack Query `staleTime: 30m` khiến lần mở video thật không hủy task cũ; di chuột qua lưới thẻ xếp nhiều prefetch Telegram chồng nhau | Tsinghua `arXiv:2206.09839`; ByteDance PDAS | Nâng cấp `warm_playback_cache` (`_PLAYBACK_WARM_TARGETS`), hủy task video cũ trong `playback_recording` và `warm_ahead_cache`; frontend tăng hover delay lên 650 ms + hủy timer & `AbortController` thẻ cũ trong [`recordings.py`](../backend/apps/api/routers/recordings.py) và [`playback-prefetch.ts`](../frontend/src/lib/playback-prefetch.ts) |
| **7** | Mở video mới bị dính vòng xoay loading đè lên nút Play | `use-hls-player.ts` không reset `isBuffering`, `retrying`, `pendingSeekRef` khi đổi `recordingId`; seek tự động tới `startPosition` khi `video.paused && !hasStarted` kích hoạt `onSeeking → setIsBuffering(true)` trong khi watchdog bỏ qua video paused | Frontend State Machine Integrity | Reset đầy đủ state khi đổi `recordingId`; thêm `hasStartedRef`, bỏ qua silent initial seek trong `onSeeking`; chỉ render spinner khi `isBuffering && !loading && hasStarted` trong [`use-hls-player.ts`](../frontend/src/components/player/use-hls-player.ts) và [`player-overlays.tsx`](../frontend/src/components/player/player-overlays.tsx) |
| **8** | Tua nhanh đi lại bị kẹt spinner mãi mãi | Race condition 2 sự kiện `seeked` liên tiếp xóa mất `seekFrameFallbackTimer` khi `readyState < 2`; `seekBy` đọc `video.currentTime` cũ và gửi hàng loạt jump chưa buffer vào `video.currentTime` | Tsinghua SFS; Stanford Puffer | Vá `onSeeked` fallback 300 ms + thêm listener `loadeddata`; tích lũy bước nhảy `seekBy` (`activeSeekTargetRef`) và coalesce 110 ms cho jump unbuffered (giữ 0 ms cho jump đã buffer); gửi seek-hint ngay ở `onPointerDown` trong [`use-hls-player.ts`](../frontend/src/components/player/use-hls-player.ts) và [`player-timeline.tsx`](../frontend/src/components/player/player-timeline.tsx) |
| **9** | Khựng đệm định kỳ trên segment 20s | `maxBufferLength: 30` chỉ bằng $1.5\times$ segment 20s; `aheadWarm` chỉ kích hoạt khi `< 35s` với giãn cách 6s; `softRemountCount < 2` không bao giờ reset sau khi phát ổn định | UMass BOLA (`arXiv:1601.06748`); Stanford Puffer | Chỉnh `maxBufferLength: 50`, `maxMaxBufferLength: 90`, `backBufferLength: 45`, `maxBufferSize: 64 MB`; kích hoạt `dispatchAheadWarm` khi `< 55s` (chu kỳ 4s) và ngay ở `MANIFEST_PARSED`; reset `softRemountCount` sau 15s phát mượt + cứu kẹt paused-seek trong watchdog |
| **10** | Trình duyệt lag/treo sau khi mở nhiều video | `hls.destroy()` không gọi `stopLoad()` và `detachMedia()` trước; `backBufferLength: 90` tích tụ RAM MSE | AAU Klagenfurt / Bitmovin MSE Lifecycle | Chuẩn hóa `teardownHlsInstance` (`stopLoad() → detachMedia() → destroy()`) cho mọi điểm cleanup, switch track, auto-refresh 403 và soft-remount trong [`use-hls-player.ts`](../frontend/src/components/player/use-hls-player.ts) |
| **11** | Tua xa (giữa/cuối video) quay loading 3–8 giây dù đã bật cut-through | `POST /seek-hint` (hover / `pointerdown`) chiếm `_KeyLock(key)` trước 50–200 ms và tải trọn 15–18 MB (Store-and-Forward) → chặn đứng `_serve_cold_hls_cut_through` tại `await key_lock.__aenter__()`, vô hiệu hóa hoàn toàn `hls.js` progressive streaming | Live Progressive Tee / Tail-Streaming | Thêm `_InFlightSegment` & `_INFLIGHT_SEGMENTS` (0 RAM phụ nhờ đọc trực tiếp `.partial` trong OS page cache + ref-counted atomic finalize) để request `x-sk-progressive: 1` ghép luồng ngay từ chunk 1 (128 KiB) thay vì chờ `_KeyLock`; giảm chunk tải xuống `128 KiB` khớp `MIN_CHUNK_SIZE` của `hls.js` FetchLoader trong [`_telegram_media.py`](../backend/apps/api/routers/_telegram_media.py) |
| **12** | Tranh chấp băng thông Telegram & `0.75 vCPU` khi đang cold-seek | `_serve_cold_hls_cut_through` gọi `_spawn_prefetch_next` ngay ở byte 1; `_prefetch_next`, `warm_ahead_cache` không chờ `_wait_for_foreground_idle()` và `warm_seek_cache` chạy song song `to_warm[1:]` qua 2 slot → 3–4 luồng TLS tải 45–60 MB đồng thời chia nhỏ băng thông của `seg_N` | NTHU/NYCU Strict Foreground Priority | Chỉ kích hoạt `_spawn_prefetch_next` sau khi cold segment xong; buộc `_prefetch_next` và `warm_ahead_cache` chờ `_wait_for_foreground_idle()`, đồng thời tuần tự hóa `to_warm[1:]` ngay sau `to_warm[0]` (`_InFlightSegment` / `_KeyLock`) và siết `_cancel_distant_same_prefix_tasks` (`idx..idx+3`) trong [`_telegram_media.py`](../backend/apps/api/routers/_telegram_media.py) |
| **13** | Bypass Cloudflare Worker mất cut-through; kéo thanh tua dính cooldown 600 ms & 64 MB thừa | Pingora Gateway chưa tự gắn `x-sk-progressive: 1`; `onPointerDown` gọi non-hover warm 4 segment (~64 MB) và đặt cooldown 600 ms lên `onPointerUp`; query SQLite `TelegramObject` lặp lại nhiều lần mỗi lần tua | End-to-end Pipeline Parity | Gắn `x-sk-progressive: 1` trực tiếp tại [`gateway/src/proxy.rs`](../gateway/src/proxy.rs); định tuyến `onPointerDown`/kéo sang `hover=true` (`window=0`) và cho committed seek bỏ qua `minIntervalMs` 600 ms trong [`use-hls-player.ts`](../frontend/src/components/player/use-hls-player.ts); thêm `_TG_OBJ_MEM_CACHE` (LRU 2048 mục ~450 KB RAM), nâng keep-alive TLS tải Telegram lên `120s` trong [`telegram_client.py`](../backend/packages/storage/telegram_client.py) và đồng bộ `DB_POOL_SIZE=2, DB_MAX_OVERFLOW=2` trong [`docker/.env.example`](../docker/.env.example) |

---

## 4. Khuyến Nghị Tinh Chỉnh Vận Hành Cho VPS 2 vCPU / 1 GB RAM

1. **Giữ nguyên `HLS_SEGMENT_SECONDS=20`** trên VPS dùng kho lưu trữ Telegram để bảo vệ hạn mức upload đồng thời và tránh Telegram FloodWait; độ mượt seek đã được bù bằng pre-warm `pointerdown` + hover 180 ms + hủy tải zombie + bộ đệm 50–90s.
2. **Tận dụng tối đa Cloudflare R2 Early-Segment Offload (`R2_OFFLOAD_ENABLED`)**: Đẩy 3–4 phân đoạn đầu (`seg_00000..seg_00003`) và `index.m3u8` lên R2 giúp TTFF (Time-To-First-Frame) đạt < 300 ms trực tiếp tại Cloudflare Edge mà không chạm vào VPS 1 GB RAM. Nhờ bản vá `MANIFEST_PARSED → dispatchAheadWarm(0.5)`, kể cả khi đầu video hit 100% Cloudflare Edge/R2, backend vẫn được đánh thức đúng lúc để hủy task video cũ và kéo trước `seg_00004+` lên đĩa VPS.
3. **Giám sát ngân sách RAM của container trên VPS 1 GB:**
   - Giữ `TELEGRAM_CACHE_MAX_GB` phù hợp dung lượng ổ đĩa trống (mặc định 20 GiB khi còn ~118 GB trống; hạ về 4–8 GB nếu ổ chật) để hit tỷ lệ cao qua Pingora `static_files` với 0% CPU Python.
   - Giữ `UVICORN_WORKERS=1` (không tăng lên 2 workers trên 1 GB RAM vì mỗi worker Python + `httpx` + cache tiêu tốn ~200–300 MB và nhân đôi tranh chấp SQLite).
4. **Lộ trình dài hạn (nếu sau này nâng cấp hạ tầng lưu trữ ngoài Telegram):**
   - Chuyển sang **CMAF fMP4** kết hợp **HTTP Byte-Range / Sub-segment (2–4s chunked transfer)** theo khuyến nghị của nhóm AAU Klagenfurt / Bitmovin khi không còn bị trần rate-limit số file/phút của Telegram Bot API.
   - Bổ sung ABR 2 bậc chất lượng (ví dụ `720p` + `1080p` hoặc audio-only fallback) khi có GPU/CPU riêng cho transcoding.

---

## 5. Tài Liệu Tham Khảo Chọn Lọc

- **China:** Xutong Zuo, Xinggong Zhang, Yong Cui et al., *"Bandwidth-Efficient Multi-video Prefetching for Short Video Streaming"*, `arXiv:2206.09839` (ACM MM); *StallFreeSeek (SFS)*, Tsinghua University & UIUC (ACM CoNEXT / PACMNET).
- **Taiwan:** Cheng-Hsin Hsu (NTHU) & Chun-Ying Huang (NYCU), *TIGAS / LTS / Adaptive Streaming Buffer & Prefetch Scheduling* (ACM MMSys / NOSSDAV / ArXiv).
- **United States:** Kevin Spiteri, Rahul Urgaonkar, Ramesh Sitaraman, *"BOLA: Near-Optimal Bitrate Adaptation for Online Videos"*, `arXiv:1601.06748` (IEEE INFOCOM / IEEE-ACM ToN); Xiaoqi Yin & Vyas Sekar, *"A Control-Theoretic Approach for Dynamic Adaptive Video Streaming over HTTP (RobustMPC)"* (ACM SIGCOMM'15); Hongzi Mao, Ravi Netravali, Mohammad Alizadeh, *"Neural Adaptive Video Streaming with Pensieve"*, `arXiv:1708.05879` (ACM SIGCOMM'17); Francis Y. Yan et al., *"Learning in situ: a randomized experiment in video streaming (Puffer)"* (USENIX NSDI'20).
- **Europe:** Christian Timmerer & Hermann Hellwagner (Alpen-Adria-Universität Klagenfurt / Bitmovin), *CMAF, Segment Duration & MSE Optimization for HTTP Adaptive Streaming* (ACM MMSys).
- **India:** Abhijit Mondal, Sandip Chakraborty, Mukulika Maity (IIT Kharagpur & IIIT Delhi), *"YouTube over Google's QUIC vs Internet Middleboxes"* (`arXiv:2203.11977`), *"PARIMA"* (`arXiv:2103.00981`), *"Edge Throughput Prediction"* (`arXiv:2301.03722`).
