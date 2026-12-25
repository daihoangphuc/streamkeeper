# smooth-video-playback.patch

Patch tổng hợp toàn bộ thay đổi product của kế hoạch "Smooth Recording Playback" (18 findings).

- Baseline: `d399384f62c68b61bc4d2a9f978a1ba9448a7a4c`
- HEAD khi xuất: `a03163895aa08a392af1838d9bba323195796948`
- Phạm vi: `backend frontend transmuxer gateway docker docs` — chỉ product source + tests,
  không gồm script phụ trợ / harness / build output. Patch không chứa chính nó.
- Quy mô: 28 files. `28 files changed, 1100 insertions(+), 159 deletions(-)`

## Áp patch trên clone sạch tại baseline

    git clone https://github.com/daihoangphuc/streamkeeper.git
    cd streamkeeper
    git checkout d399384f62c68b61bc4d2a9f978a1ba9448a7a4c
    git checkout main -- patches/smooth-video-playback.patch
    git apply --check patches/smooth-video-playback.patch
    git apply patches/smooth-video-playback.patch

(`git checkout main -- ...` chỉ để lấy file patch từ main về working tree baseline;
có thể `git reset` sau đó để bỏ stage file patch.)

## Rollback

    git apply -R patches/smooth-video-playback.patch

## Tái sinh patch (KHÔNG dùng `>` của PowerShell 5.1 — sẽ ra UTF-16)

    git diff --binary --output=patches/smooth-video-playback.patch d399384f62c68b61bc4d2a9f978a1ba9448a7a4c..a03163895aa08a392af1838d9bba323195796948 -- backend frontend transmuxer gateway docker docs

## Đã verify (bước A)

- `git apply --check` trên worktree sạch tại baseline: PASS.
- Apply thật + `git add -A` + `git diff --cached a03163895aa08a392af1838d9bba323195796948`: RỖNG — cây sau apply khớp 100% main.

## Deploy (giữ limit VPS 2 vCPU / 1 GB — chi tiết ở PLAN mục D)

- Python: rebuild image API + worker trên VPS.
- Rust: rebuild binary gateway + transmuxer (master + edge image).
- F9g: áp compose cache `ro -> rw`, recreate caddy; verify atime bằng
  `stat -c "%X %Y"` trước/sau request.
- Frontend + worker*.ts: build Vite + deploy Cloudflare Worker; edge-worker deploy riêng.
- `r2_offload_early_segments` != 2 thì đặt `R2_HOT_EARLY_SEGMENTS` cho Worker khớp.

## Số đo before/after

Xem [docs/playback-smooth-perf.md](../docs/playback-smooth-perf.md) — bảng số đo thật (harness mô phỏng, HTTP + browser). Số production VPS sẽ bổ sung ở bước D.
