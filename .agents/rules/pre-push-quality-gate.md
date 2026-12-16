---
trigger: always_on
description: Always verify SonarQube/SonarCloud quality gate and all CI/CD checks before running git push in StreamKeeper.
---

## Pre-Push Quality Gate (Sonar + Full CI/CD)

Trước khi thực hiện `git push` trong dự án `d:\Tools\streamkeeper`, **bắt buộc** phải hoàn thành đầy đủ các bước sau và xác nhận không có lỗi:

1. **Kiểm tra SonarQube / SonarCloud:**
   - Kiểm tra `sonar quality-gate status -p daihoangphuc_streamkeeper --branch main --format json` và `sonar list issues -p daihoangphuc_streamkeeper --branch main --statuses OPEN,CONFIRMED --new-code --format toon`.
   - Rà soát code vừa sửa không vi phạm các quy tắc bảo mật/chất lượng của Sonar (không `curl | bash` thiếu xác thực SHA-256, không thiếu `--proto '=https'`, kiểm tra `event.origin` trực tiếp trong listener `message`, tránh regex backtracking, v.v.).
2. **Đảm bảo toàn bộ CI/CD checks PASS trước khi push:**
   - **Backend** (khi có thay đổi `backend/` hoặc `docker/`):
     - `cd backend && uv run ruff check .`
     - `cd backend && uv run alembic heads` (đảm bảo chỉ có 1 head duy nhất và kiểm thử upgrade/downgrade khi thêm migration)
     - `cd backend && uv run pytest -q`
     - Xác thực cú pháp các file `docker/docker-compose*.yml` nếu có chỉnh sửa.
   - **Frontend** (khi có thay đổi `frontend/`):
     - `cd frontend && npm run typecheck && npm run lint && npm test && node scripts/audit-dependencies.mjs && npm run build`
   - **Rust Gateway / Transmuxer / Edge Worker** (khi có thay đổi `gateway/`, `transmuxer/`, `edge-worker/`):
     - Chạy `cargo clippy` & `cargo test` tương ứng.
3. **Chỉ thực hiện `git push` khi toàn bộ các kiểm tra trên đều PASS 100%.**
