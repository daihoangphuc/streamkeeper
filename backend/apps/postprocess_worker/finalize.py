"""Finalize: bien cac segment HLS (hoac parts mkv legacy) thanh ban ghi luu tru.

Tach khoi jobs.py: day la luong phuc tap nhat cua worker (claim/lease, upload
song song, thumbnail, probe, DB commit, webhook) va tu xua da la "main() thu
hai" cua he thong. Mien crash-resumable: playlist + dia la nguon su that, lan
thu lai chi upload phan con thieu.
"""
from __future__ import annotations

import asyncio
import json
import os
import random
import re
import shutil
import time
import uuid
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from uuid import UUID

from sqlalchemy import func, or_, select, update
from sqlalchemy.exc import OperationalError

from apps.postprocess_worker.media import ffprobe, run
from apps.postprocess_worker.notify import dispatch_event
from apps.postprocess_worker.progress import (
    PROGRESS_MIN_INTERVAL_SECONDS,
    PROGRESS_SEGMENT_STRIDE,
    fail_session,
    update_progress,
)
from apps.postprocess_worker.storyboard import make_storyboard
from apps.postprocess_worker.thumbnail import make_thumbnail
from packages.core.domain import EventType
from packages.core.hls import (
    ensure_vod_manifest,
    is_safe_hls_init,
    local_ts_segment_modes,
    local_ts_segment_sizes,
    manifest_has_track_map,
    manifest_needs_sanitization,
    sanitize_vod_manifest,
    total_hls_duration_seconds,
)
from packages.core.logging import _mask_string, get_logger
from packages.core.metrics import postprocess_duration_seconds, recordings_finished_total
from packages.core.settings import get_settings
from packages.db.models import (
    RecordingFile,
    RecordingSession,
    Target,
    TelegramObject,
    UserRecording,
)
from packages.db.session import (
    retry_on_sqlite_busy,
    session_scope,
    storage_key_prefix_filter,
    write_session_scope,
)
from packages.storage import get_storage
from packages.storage.r2_offload import mirror_thumbnail_to_r2
from packages.storage.telegram_client import (
    TelegramCircuitOpenError,
    TelegramFloodWaitError,
    TelegramTransportError,
)

log = get_logger("postprocess")


def write_concat_file(path: str, parts: list[str], session_dir: str) -> None:
    with open(path, "w", encoding="utf-8") as fh:
        fh.writelines(f"file '{os.path.join(session_dir, name)}'\n" for name in parts)


# --- HLS finalize helpers ----------------------------------------------------

_SEGMENT_NAME_RE = re.compile(r"^seg_(\d+)(?:_(?:part\d+|p\d+))?\.(?:ts|m4s)$", re.IGNORECASE)
_STREAM_META_RES_RE = re.compile(r"^\d{2,5}x\d{2,5}$")
_STREAM_META_CODEC_RE = re.compile(r"^[a-z0-9_.-]{1,32}$")


def _read_transmuxer_stream_meta(sdir: str) -> dict[str, str | None]:
    """Read optional zero-ffprobe `stream_meta.json` produced by the Rust transmuxer."""
    out: dict[str, str | None] = {
        "resolution": None,
        "video_codec": None,
        "audio_codec": None,
    }
    meta_path = os.path.join(sdir, "stream_meta.json")
    if not os.path.isfile(meta_path):
        return out
    try:
        with open(meta_path, encoding="utf-8") as fh:
            raw = json.load(fh)
    except (OSError, ValueError):
        return out
    if not isinstance(raw, dict):
        return out
    res = raw.get("resolution")
    if isinstance(res, str) and _STREAM_META_RES_RE.fullmatch(res.strip()):
        out["resolution"] = res.strip()
    vc = raw.get("video_codec")
    if isinstance(vc, str) and _STREAM_META_CODEC_RE.fullmatch(vc.strip().lower()):
        out["video_codec"] = vc.strip().lower()
    ac = raw.get("audio_codec")
    if isinstance(ac, str) and _STREAM_META_CODEC_RE.fullmatch(ac.strip().lower()):
        out["audio_codec"] = ac.strip().lower()
    return out


async def _upload_thumbnail_safely(
    storage, thumb, thumb_key, thumb_type, *, user_chat_id, user_bot_token, session_id
) -> bool:
    """Upload the thumbnail without failing the whole recording on error.

    Video is already safe on storage at this point; a missing cover image must
    not crash finalize before the RecordingFile row is created.
    """
    try:
        await storage.upload_file(
            thumb, thumb_key, thumb_type, chat_id=user_chat_id, bot_token=user_bot_token
        )
    except Exception as exc:  # noqa: BLE001
        log.warning("finalize.thumbnail_upload_failed", err=str(exc), session_id=str(session_id))
        return False
    await mirror_thumbnail_to_r2(get_settings(), thumb, thumb_key, thumb_type)
    return True


def hls_init_files(sdir: str) -> list[str]:
    """Finished CMAF init segment filenames (`init.mp4`, `init_NNNNN.mp4`), sorted."""
    try:
        with os.scandir(sdir) as it:
            return sorted(
                entry.name for entry in it if entry.is_file() and is_safe_hls_init(entry.name)
            )
    except OSError:
        return []


def _select_init_for_segment(init_names: list[str], seg_idx: int) -> str | None:
    if not init_names:
        return None
    best: tuple[int, str] | None = None
    for name in init_names:
        low = name.lower()
        if low == "init.mp4":
            num = 0
        else:
            stem = low.removeprefix("init_").removesuffix(".mp4")
            num = int(stem) if stem.isdigit() else 0
        if num <= seg_idx and (best is None or num >= best[0]):
            best = (num, name)
    if best is not None:
        return best[1]
    return "init.mp4" if "init.mp4" in init_names else init_names[0]


def _concat_init_and_segment(init_path: str, seg_path: str, out_path: str) -> None:
    with open(out_path, "wb") as out_fh:
        with open(init_path, "rb") as f1:
            shutil.copyfileobj(f1, out_fh)
        with open(seg_path, "rb") as f2:
            shutil.copyfileobj(f2, out_fh)


def hls_segments(sdir: str) -> list[str]:
    """Finished segment filenames, sorted. `.tmp` files (ffmpeg still writing)
    are excluded by the strict name match.
    """
    try:
        with os.scandir(sdir) as it:
            return sorted(
                entry.name for entry in it if entry.is_file() and _SEGMENT_NAME_RE.match(entry.name)
            )
    except OSError:
        return []



def playlist_segments(sdir: str) -> list[str]:
    """Segment ten trong index.m3u8.

    Ke tu khi recorder day segment len storage ngay trong luc ghi (va xoa khoi
    scratch), danh sach file .ts tren dia KHONG con la toan bo ban ghi. Playlist
    moi la nguon su that.
    """
    try:
        with open(os.path.join(sdir, "index.m3u8"), encoding="utf-8", errors="replace") as fh:
            lines = fh.read().splitlines()
    except OSError:
        return []
    return sorted(n for n in (ln.strip() for ln in lines) if _SEGMENT_NAME_RE.match(n))


def playlist_init_names(sdir: str) -> list[str]:
    """CMAF init filenames referenced by #EXT-X-MAP in index.m3u8."""
    try:
        with open(os.path.join(sdir, "index.m3u8"), encoding="utf-8", errors="replace") as fh:
            lines = fh.read().splitlines()
    except OSError:
        return []
    names: list[str] = []
    for line in lines:
        line = line.strip()
        if line.upper().startswith("#EXT-X-MAP:"):
            m = re.search(r'URI="([^"]+)"', line)
            if m:
                name = m.group(1).rsplit("/", 1)[-1]
                if is_safe_hls_init(name) and name not in names:
                    names.append(name)
    return names


async def uploaded_objects(base: str) -> dict[str, tuple[int, str]]:
    """Trang thai tung segment da nam tren storage, tra ve theo ten file.

    Tra ve ``name -> (size_bytes, state)``: state cho phep lan thu lai SKIP
    nhung segment da upload thanh cong (idempotent retry) thay vi upload lai
    ca ban ghi; size dung de tinh dung luong tong.
    """
    # Edge worker up theo key trần "<sid>/seg_*.ts", master theo
    # "<platform>/<user>/<sid>/seg_*.ts". Phải khớp cả 2, nếu không
    # uploaded_names rỗng -> retry up lại toàn bộ + reconcile mù.
    sid = base.rsplit("/", 1)[-1]
    async with session_scope() as session:
        rows = (
            await session.execute(
                select(
                    TelegramObject.storage_key,
                    TelegramObject.size_bytes,
                    TelegramObject.state,
                    TelegramObject.file_id,
                ).where(
                    or_(
                        storage_key_prefix_filter(TelegramObject.storage_key, f"{base}/seg_"),
                        storage_key_prefix_filter(TelegramObject.storage_key, f"{sid}/seg_"),
                        storage_key_prefix_filter(TelegramObject.storage_key, f"{base}/init"),
                        storage_key_prefix_filter(TelegramObject.storage_key, f"{sid}/init"),
                    )
                )
            )
        ).all()
    # A row claiming state="uploaded" without a file_id is not durable
    # proof the object exists on Telegram; surface it as a distinct state
    # so completeness checks and idempotent-skip do not trust it.
    return {
        key.rsplit("/", 1)[-1]: (
            int(size or 0),
            state if (state != "uploaded" or file_id) else "uploaded_no_file_id",
        )
        for key, size, state, file_id in rows
    }


def _reapply_split_sidecars(sdir: str, playlist: str) -> None:
    """Finding 17b: re-apply persisted split mappings to the playlist at finalize
    (recorder stopped). Idempotent: if the playlist already lists the parts, the
    original name is absent and each rewrite is a no-op. Guarantees the uploaded
    manifest references the parts that actually have storage file_ids (no 404 hole)."""
    import glob
    import json

    from packages.storage.telegram import _rewrite_manifest_on_split

    for sidecar in sorted(glob.glob(os.path.join(sdir, "*.sk_parts.json"))):
        try:
            with open(sidecar, encoding="utf-8") as fh:
                data = json.load(fh)
            orig = data["orig"]
            parts = [(n, float(d)) for n, d in data["parts"]]
        except (OSError, ValueError, KeyError, TypeError):
            continue
        _rewrite_manifest_on_split(playlist, orig, parts)


def close_playlist(
    playlist: str,
    *,
    extra_segment_sizes: dict[str, int] | None = None,
    extra_segment_modes: dict[str, str] | None = None,
) -> float:
    """Turn the still-open live playlist into a finished VOD one and return its
    total duration (sum of #EXTINF), which is exact and free -- no ffprobe pass
    over the whole recording.

    Written to a temp file then os.replace'd so a crash mid-write can never
    leave a truncated playlist behind.
    """
    with open(playlist, "r", encoding="utf-8") as fh:
        lines = fh.read().splitlines()

    vod_content = ensure_vod_manifest("\n".join(lines) + "\n")
    needs_sanitize = manifest_needs_sanitization(vod_content)
    if needs_sanitize or not manifest_has_track_map(vod_content):
        sdir = os.path.dirname(playlist)
        disk_sizes = local_ts_segment_sizes(sdir)
        disk_modes = local_ts_segment_modes(sdir)
        merged_sizes = {**(extra_segment_sizes or {}), **disk_sizes}
        merged_modes = {**(extra_segment_modes or {}), **disk_modes}
        annotate_tracks = bool(merged_sizes or merged_modes)
        if needs_sanitize or annotate_tracks:
            vod_content = sanitize_vod_manifest(
                vod_content,
                segment_sizes=merged_sizes or None,
                segment_modes=merged_modes or None,
                annotate_tracks=annotate_tracks,
            )

    total = total_hls_duration_seconds(vod_content)

    tmp = playlist + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        fh.write(vod_content)
        fh.flush()
        os.fsync(fh.fileno())
    os.replace(tmp, playlist)
    return total


# --- Claim / lease: chong double-finalize ------------------------------------

# Setting moi (getattr + default, luong config se khai bao chinh thuc):
#   finalize_retry_max_delay_seconds   (mac dinh 1800 = 30 phut)
#   finalize_retry_jitter_ratio        (mac dinh 0.25)
#   finalize_cancel_retry_delay_seconds (mac dinh 45)
DEFAULT_RETRY_MAX_DELAY_SECONDS = 1800.0
DEFAULT_RETRY_JITTER_RATIO = 0.25
DEFAULT_CANCEL_RETRY_DELAY_SECONDS = 45.0


def finalize_retry_backoff_seconds(
    attempt: int,
    base_seconds: float,
    *,
    cap_seconds: float = DEFAULT_RETRY_MAX_DELAY_SECONDS,
    jitter_ratio: float = DEFAULT_RETRY_JITTER_RATIO,
    rand: Callable[[], float] = random.random,
) -> float:
    """Exponential backoff + symmetric jitter for finalize retries.

    delay = min(cap, base * 2**attempt) scaled by ``1 +/- jitter_ratio``.
    ``attempt`` is the retry_count minted by claim_finalize (>=1 for a
    failed try), so the first retry waits ~2*base. The cap applies before
    jitter, so the result is bounded by ``cap * (1 + jitter_ratio)``.
    Pure function: ``rand`` is injectable for tests.
    """
    base = max(0.0, float(base_seconds))
    cap = max(base, float(cap_seconds)) if cap_seconds else base
    exponent = max(0, int(attempt))
    # Clamp the exponent so a huge retry_count cannot overflow float math.
    raw = min(cap, base * float(2 ** min(exponent, 30)))
    ratio = min(0.9, max(0.0, float(jitter_ratio)))
    if ratio == 0.0 or raw == 0.0:
        return raw
    return raw * (1.0 - ratio + 2.0 * ratio * min(1.0, max(0.0, rand())))


def compute_next_retry_at(now: datetime, delay_seconds: float) -> datetime:
    """``now + delay`` as an aware UTC datetime (naive input assumed UTC)."""
    base = now if now.tzinfo is not None else now.replace(tzinfo=UTC)
    return base.astimezone(UTC) + timedelta(seconds=max(0.0, float(delay_seconds)))


def _retry_delay_from_settings(settings: object, attempt: int) -> float:
    return finalize_retry_backoff_seconds(
        attempt,
        float(getattr(settings, "finalize_retry_delay_seconds", 30.0)),
        cap_seconds=float(
            getattr(
                settings,
                "finalize_retry_max_delay_seconds",
                DEFAULT_RETRY_MAX_DELAY_SECONDS,
            )
        ),
        jitter_ratio=float(
            getattr(settings, "finalize_retry_jitter_ratio", DEFAULT_RETRY_JITTER_RATIO)
        ),
    )


def is_finalize_infra_error(exc: BaseException) -> bool:
    """Transient infrastructure failure that should not burn a finalize attempt.

    DB lock/connection errors and network timeouts say nothing about the
    recording itself; refunding the attempt (with backoff + the
    finalize_max_finalizing_hours ceiling in the sweeper) keeps a 3-minute
    outage from permanently failing healthy sessions. Flood-wait has its
    own handler and is not classified here.
    """
    return isinstance(
        exc,
        (
            OperationalError,
            ConnectionError,
            TimeoutError,
            TelegramTransportError,
            TelegramCircuitOpenError,
        ),
    )


async def claim_finalize(session_id: uuid.UUID) -> int:
    """Claim quyen finalize duy nhat cho session, tra ve so lan da thu (>=1).

    Day la lease/claim thay cho khoa dedup 1h trong queue: mot lan thu MOI chi
    duoc chay khi (a) session chua tung o trang thai finalizing, hoac (b) lan
    truoc da nha lease (progress_updated_at = NULL khi that bai), hoac (c) lan
    truoc chet cung ma khong cap nhat progress trong finalize_retry_stale_seconds.

    Tra ve 0 nghia la co mot lan finalize KHAC van con song (progress con moi):
    ke goi phai lui khoi ngay thay vi chay song song -- truoc day day chinh la
    kich ban double-finalize: key queue het han giua chung, reconcile dua lai
    vao hang doi, lan thu hai dung vao unique constraint va be mot session
    khoe khoan thanh "failed".
    """
    settings = get_settings()
    stale = float(getattr(settings, "finalize_retry_stale_seconds", 300.0))
    cutoff = datetime.now(UTC) - timedelta(seconds=stale)
    # BEGIN IMMEDIATE: claim la diem nong read-modify-write, tranh
    # SQLITE_BUSY_SNAPSHOT khi writer khac commit xen giua.
    async with write_session_scope() as session:
        res = await session.execute(
            update(RecordingSession)
            .where(
                RecordingSession.id == session_id,
                # Whitelist: terminal sessions (completed/failed/finished)
                # and pending ones can never be (re)claimed for finalize.
                RecordingSession.status.in_(("claimed", "recording", "finalizing")),
                or_(
                    RecordingSession.status != "finalizing",
                    RecordingSession.progress_updated_at.is_(None),
                    RecordingSession.progress_updated_at < cutoff,
                ),
                # Durable retry schedule is authoritative: a duplicate or
                # manual enqueue must not finalize before flood/backoff due.
                or_(
                    RecordingSession.status != "finalizing",
                    RecordingSession.next_retry_at.is_(None),
                    RecordingSession.next_retry_at <= datetime.now(UTC),
                ),
            )
            .values(
                status="finalizing",
                retry_count=RecordingSession.retry_count + 1,
                progress_updated_at=datetime.now(UTC),
                # Attempt moi da nhan viec: lich retry cu khong con y nghia,
                # sweeper khong duoc enqueue trung khi lease dang tuoi.
                next_retry_at=None,
            )
        )
        claimed = (res.rowcount or 0) > 0
    if not claimed:
        return 0
    async with session_scope() as session:
        row = await session.get(RecordingSession, session_id)
        return int(row.retry_count) if row is not None else 1


async def release_finalize_lease(
    session_id: uuid.UUID,
    error_message: str,
    attempt: int | None = None,
    *,
    next_retry_at: datetime | None = None,
    refund_attempt: bool = False,
) -> bool:
    """Nha lease sau mot lan thu that bai (NHUNG con se thu lai).

    progress_updated_at = NULL la dieu kien de lan thu lai vuot qua CAS trong
    claim_finalize ma khong phai doi het cua so stale. ``next_retry_at`` duoc
    persist cung transaction: day la lich retry BEN VUNG -- sweeper
    backend-agnostic trong reconcile.py se enqueue lai khi den han, ke ca
    sau restart / queue day / cancellation (khong con sleep-task trong RAM).
    ``next_retry_at=None`` giu nguyen cot (caller cu); sweeper van cuu duoc
    qua nhanh progress NULL + next_retry_at NULL.

    ``refund_attempt`` tra lai attempt cho loi ha tang/flood/cancel: claim da
    tang retry_count, refund giam xuong attempt-1 trong cung update co
    fencing. Attempt ke tiep se nhan lai cung so hieu -- an toan vi attempt
    cu da ket thuc han sau khi release (khong con code nao chay tiep voi
    token do), va tran finalize_max_finalizing_hours o sweeper chan vong
    refund vo han.

    Tra ve True neu update duoc ap dung (dung fencing), False neu bi tu choi
    hoac loi DB (da log, khong raise: release la best-effort).
    """
    conditions = [
        RecordingSession.id == session_id,
        RecordingSession.status == "finalizing",
    ]
    if attempt is not None:
        # Fencing: only the attempt that owns the lease (retry_count is the
        # fencing token minted by claim_finalize) may release it. A stale
        # attempt releasing here would null the live attempt's lease clock
        # and invite a third parallel finalize.
        conditions.append(RecordingSession.retry_count == attempt)
    values: dict[str, object] = {
        "phase": "retrying",
        "error_message": error_message[:500],
        "progress_updated_at": None,
    }
    if next_retry_at is not None:
        values["next_retry_at"] = next_retry_at
    if refund_attempt and attempt is not None and attempt >= 1:
        values["retry_count"] = attempt - 1

    async def _release_once() -> bool:
        async with write_session_scope() as session:
            res = await session.execute(
                update(RecordingSession).where(*conditions).values(**values)
            )
            return (res.rowcount or 0) == 1

    try:
        # Fenced update idempotent -> retry toan transaction khi SQLite busy.
        return await retry_on_sqlite_busy(_release_once)
    except Exception as exc:  # noqa: BLE001
        log.warning(
            "finalize.lease_release_failed", session_id=str(session_id), err=str(exc)
        )
        return False


def schedule_finalize_retry(session_id: uuid.UUID, delay_seconds: float, attempt: int) -> None:
    """Deprecated compat shim: retry gio la durable qua next_retry_at.

    Truoc day ham nay tao sleep-task trong RAM (mat khi restart, khong cuu
    duoc khi queue day). Caller phai persist lich qua
    release_finalize_lease(next_retry_at=...); sweeper trong reconcile.py
    enqueue lai khi den han. Ham giu lai de khong vo import/monkeypatch cu.
    """
    log.info(
        "finalize.retry_durable_scheduled",
        session_id=str(session_id),
        attempt=attempt,
        delay_seconds=delay_seconds,
    )


async def prewarm_finalized_recording(
    storage: object,
    video_key: str,
    settings: object,
    *,
    session_id: str | uuid.UUID | None = None,
) -> None:
    """Best-effort prewarm of a finalized HLS recording's opening window.

    Uses the same playback warm path as a player open so downloaded segments
    are registered in cache accounting and evicted under the shared
    ``telegram_cache_max_gb`` budget. Only runs for Telegram-backed HLS
    recordings; failures are logged and never fail finalize.
    """
    if (getattr(settings, "storage_backend", "") or "").strip().lower() != "telegram":
        return
    if not getattr(settings, "telegram_post_finalize_prewarm", True):
        return
    if not str(video_key).endswith("/index.m3u8"):
        return
    try:
        from packages.storage.r2_offload import get_r2_segments_mode, is_r2_configured

        if get_r2_segments_mode(settings) == "full" and is_r2_configured(settings):
            # Full R2 mode: segments are mirrored in the background to R2 and
            # the edge Worker serves them directly, so warming the VPS cache
            # at finalize would only compete for WAN/CPU with the mirror pass.
            log.info(
                "finalize.prewarm_skipped_r2_full",
                session_id=str(session_id) if session_id is not None else None,
                key=video_key,
            )
            return

        from apps.api.routers._telegram_media import warm_playback_cache

        await warm_playback_cache(storage, video_key, settings)
        log.info(
            "finalize.prewarm_scheduled",
            session_id=str(session_id) if session_id is not None else None,
            key=video_key,
        )
    except Exception as exc:  # noqa: BLE001 - prewarm must never break finalize
        log.warning(
            "finalize.prewarm_failed",
            session_id=str(session_id) if session_id is not None else None,
            key=video_key,
            err=_mask_string(str(exc)),
        )


# --- Luong finalize chinh -----------------------------------------------------

async def finalize_session(session_id: str | uuid.UUID) -> None:
    # Queue day sang dang chuoi (queue.py ep str()), nhung cot khoa chinh la
    # Uuid(as_uuid=True). SQLite khong co kieu UUID gon nen SQLAlchemy phai goi
    # value.hex de dong goi -> chuoi khong co .hex -> AttributeError.
    # Postgres/asyncpg chap nhan ca chuoi nen loi nay chi xuat hien tren SQLite.
    if isinstance(session_id, str):
        session_id = uuid.UUID(session_id)
    settings = get_settings()
    started = time.monotonic()
    sdir = os.path.join(settings.recorder_local_scratch_dir, str(session_id))
    platform_code = "unknown"
    target_id = None
    attempt = 0  # so lan thu hien tai (0 = chua claim); duoc claim_finalize cap nhat
    completed_committed = False  # post-commit errors must never flip completed->failed
    try:
        # Write scope: pin_session_storage_routing co the ghi snapshot routing
        # (read-then-write) trong cung transaction ngan nay.
        async with write_session_scope() as session:
            rec = await session.get(RecordingSession, session_id)
            if rec is None:
                return
            existing = (await session.execute(
                select(RecordingFile)
                .where(
                    RecordingFile.session_id == session_id,
                    (
                        RecordingFile.storage_key.like("%/index.m3u8")
                        | (RecordingFile.format == "mp4")
                    ),
                )
                .limit(1)
            )).scalar_one_or_none()
            if rec.status == "completed" or existing is not None:
                if existing is not None and rec.status in (
                    "claimed",
                    "recording",
                    "finalizing",
                ):
                    # Master file exists but a terminal CAS was lost earlier:
                    # close out instead of stranding non-terminal (poller
                    # would eventually fail a recording that exists).
                    rec.status = "completed"
                    rec.phase = "completed"
                    if rec.ended_at is None:
                        rec.ended_at = datetime.now(UTC)
                log.info("finalize.already_completed", session_id=str(session_id))
                return
            target = await session.get(Target, rec.target_id)
            platform_code = target.platform.code
            username = target.external_username
            target_id = rec.target_id

            from packages.db.storage_routing import pin_session_storage_routing
            user_chat_id, user_bot_token = await pin_session_storage_routing(session, rec)

        # Claim lease truoc khi lam bat cu viec nang nao: neu mot lan finalize
        # khac van con song (progress con moi) thi lui khoi ngay. Khong co buoc
        # nay, hai lan thu chay song song khi key queue het han giua chung va
        # lan thua be session khoe thanh "failed" (xem claim_finalize).
        attempt = await claim_finalize(session_id)
        if attempt == 0:
            log.info(
                "finalize.claim_rejected",
                session_id=str(session_id),
                reason="another_attempt_active",
            )
            return
        log.info("finalize.claimed", session_id=str(session_id), attempt=attempt)

        def _scan_session_inputs() -> tuple[
            set[str], list[str], list[str], str, bool, dict[str, int]
        ]:
            sdir_exists = os.path.isdir(sdir)
            on_disk_set = set(hls_segments(sdir)) if sdir_exists else set()
            # Hop dia + playlist: nhung segment da duoc streaming upload day di roi
            # xoa khoi scratch VAN thuoc ve ban ghi nay.
            segs = sorted(on_disk_set | set(playlist_segments(sdir)))
            mkv_parts = (
                sorted(f for f in os.listdir(sdir) if f.endswith(".mkv") and f.startswith("part_"))
                if sdir_exists
                else []
            )
            pl_path = os.path.join(sdir, "index.m3u8")
            hls_flag = bool(segs) and os.path.isfile(pl_path)
            sizes: dict[str, int] = {}
            for name in on_disk_set:
                try:
                    sizes[name] = os.path.getsize(os.path.join(sdir, name))
                except OSError:
                    sizes[name] = 0
            return on_disk_set, segs, mkv_parts, pl_path, hls_flag, sizes

        on_disk, segments, parts, playlist, is_hls, disk_sizes = await asyncio.to_thread(
            _scan_session_inputs
        )

        if not is_hls and not parts:
            await fail_session(session_id, "no segments to finalize", attempt=attempt)
            recordings_finished_total.labels(platform=platform_code, result="failed").inc()
            return

        storage = get_storage(settings)
        await storage.ensure_bucket()
        base = f"{platform_code}/{username}/{session_id}"
        # thumb / thumb_key / thumb_type duoc quyet dinh khi render (webp hoac
        # jpg fallback) -- xem make_thumbnail.
        storyboard_key: str | None = None

        if is_hls:
            # ---- HLS path: no concat, no remux, no second copy of the video ----
            # Chi xet file 0 byte trong so nhung file CON tren dia -- segment da
            # upload xong thi khong con o day nua va khong phai la loi.
            empty = [n for n in segments if n in on_disk and disk_sizes.get(n, 0) == 0]
            if empty:
                log.warning("finalize.empty_segments", count=len(empty), session_id=str(session_id))
                empty_set = set(empty)
                segments = [n for n in segments if n not in empty_set]
                on_disk -= empty_set

                def _remove_empty() -> None:
                    for name in empty:
                        try:
                            os.remove(os.path.join(sdir, name))
                        except OSError:
                            pass

                await asyncio.to_thread(_remove_empty)
            if not segments:
                await fail_session(session_id, "no playable segments to finalize", attempt=attempt)
                recordings_finished_total.labels(platform=platform_code, result="failed").inc()
                return

            # Kich thuoc lay tu dia neu file con do, nguoc lai lay tu bang object
            # da luu tru. uploaded_names = segment da upload THANH CONG o lan thu
            # truoc -- lan thu lai bo qua chung (idempotent retry), chi upload
            # phan con thieu.
            remote_objects = await uploaded_objects(base)
            remote_sizes = {name: size for name, (size, _state) in remote_objects.items()}
            uploaded_names = {
                name for name, (_size, state) in remote_objects.items() if state == "uploaded"
            }
            merged_sizes = {**remote_sizes, **disk_sizes}
            # Finding 17b: restore part-renames the recorder may have clobbered
            # mid-recording BEFORE closing/sanitizing the playlist for upload.
            await asyncio.to_thread(_reapply_split_sidecars, sdir, playlist)
            duration = int(
                await asyncio.to_thread(
                    close_playlist,
                    playlist,
                    extra_segment_sizes=merged_sizes or None,
                )
            )

            def _seg_size(name: str) -> int:
                if name in on_disk:
                    return disk_sizes.get(name, 0)
                return remote_sizes.get(name, 0)

            total_bytes = sum(_seg_size(n) for n in segments)
            biggest = max((_seg_size(n) for n in segments), default=0)
            limit = settings.hls_max_segment_mb * 1024 * 1024
            if biggest > limit:
                # Not fatal now, but phase B's archive tier has a hard per-object
                # ceiling, so record it loudly while it is cheap to notice.
                log.warning(
                    "finalize.segment_too_large",
                    biggest_bytes=biggest,
                    limit_bytes=limit,
                    session_id=str(session_id),
                )

            # Thumbnail/probe chay SONG SONG voi upload segment o duoi:
            # decode 1 segment (worst-case 240s WebP+JPG) khong con chan
            # duong du lieu. Segment probe duoc giu lai tren dia cho den
            # khi task xong (xem guard xoa trong _upload_segment).
            probe_name: str | None = None
            async def _thumbnail_and_probe():
                nonlocal duration, probe_name
                # Thumbnail from the segment nearest 10% in -- decoding one 6s segment
                # costs nothing, versus seeking into a multi-GB file.
                # Voi streaming upload, segment o moc 10% thuong da roi khoi dia, nen
                # chon segment con lai tren dia gan moc do nhat.
                disk_order = [n for n in segments if n in on_disk]
                if disk_order:
                    wanted = segments[min(len(segments) - 1, int(len(segments) * 0.1))]
                    probe_name = wanted if wanted in on_disk else disk_order[0]
                    probe_target = os.path.join(sdir, probe_name)
                else:
                    probe_target = None

                if probe_target is not None:
                    # make_thumbnail already decodes the first frame of this segment.
                    # Parse duration/codecs/resolution from that same ffmpeg run
                    # instead of launching a second ffprobe on the same file.
                    # For CMAF fMP4 `.m4s` fragments, prepend the matching `init*.mp4`
                    # so FFmpeg can decode the standalone fragment.
                    thumb_temp_probe: str | None = None
                    effective_probe = probe_target
                    if probe_target.lower().endswith(".m4s"):
                        local_inits_for_probe = await asyncio.to_thread(hls_init_files, sdir)
                        seg_m = _SEGMENT_NAME_RE.match(os.path.basename(probe_target))
                        seg_idx = int(seg_m.group(1)) if seg_m else 0
                        chosen_init = _select_init_for_segment(local_inits_for_probe, seg_idx)
                        if chosen_init:
                            thumb_temp_probe = os.path.join(sdir, ".thumb_probe.mp4")
                            try:
                                await asyncio.to_thread(
                                    _concat_init_and_segment,
                                    os.path.join(sdir, chosen_init),
                                    probe_target,
                                    thumb_temp_probe,
                                )
                                effective_probe = thumb_temp_probe
                            except OSError:
                                thumb_temp_probe = None
                    try:
                        thumb, thumb_key, thumb_type, thumb_ok, probe = await make_thumbnail(
                            sdir, base, effective_probe, settings, with_metadata=True
                        )
                    finally:
                        if thumb_temp_probe and await asyncio.to_thread(os.path.exists, thumb_temp_probe):
                            try:
                                await asyncio.to_thread(os.remove, thumb_temp_probe)
                            except OSError:
                                pass
                else:
                    # Khong con segment nao tren dia (moi thu da luu tru xong).
                    # Thieu thumbnail khong duoc phep lam hong ban ghi.
                    # Dict phai co day du cac khoa ma RecordingFile doc o cuoi
                    # luong (resolution, video_codec, audio_codec); thieu khoa o
                    # day thi KeyError ngay truoc khi commit, bay gio every
                    # streaming-upload session deu bi danh dau "failed" thay vi
                    # hoan tat voi metadata rong.
                    log.warning("finalize.no_local_segment_for_probe", session_id=str(session_id))
                    thumb, thumb_key, thumb_type, thumb_ok = ("", "", "", False)
                    probe = {
                        "duration": 0.0,
                        "resolution": None,
                        "video_codec": None,
                        "audio_codec": None,
                    }

                if not (probe.get("resolution") and probe.get("video_codec") and probe.get("audio_codec")):
                    rust_meta = await asyncio.to_thread(_read_transmuxer_stream_meta, sdir)
                    for key in ("resolution", "video_codec", "audio_codec"):
                        if not probe.get(key) and rust_meta.get(key):
                            probe[key] = rust_meta[key]

                if duration <= 0:
                    # Playlist had no usable #EXTINF -- fall back to probing.
                    duration = int((probe.get("duration") or 0) * len(segments))

                return thumb, thumb_key, thumb_type, thumb_ok, probe
            thumb_task = asyncio.create_task(_thumbnail_and_probe())

            video_key = f"{base}/index.m3u8"
            # Move file by file. Never read a recording into memory: on a 956 MB
            # box a single buffered GB-scale file is an instant OOM kill.
            #
            # With the Telegram backend this loop is also rate-limited to roughly
            # one object per second, so a 3-hour recording is ~1800 segments and
            # ~30 minutes of uploading. That is fine -- it runs in the background
            # worker and the recording is already safe on disk -- but it must be
            # crash-resumable and it must log progress, otherwise an operator
            # watching the logs concludes the worker has hung.
            total = len(segments)
            bytes_done = 0
            last_written_done = 0
            last_written_time = time.monotonic()

            await update_progress(
                session_id, "uploading", 0, total, 0, total_bytes, attempt=attempt
            )

            # Upload SONG SONG thay vi tuan tu.
            #
            # Truoc day vong lap nay upload tung segment mot va moi lan upload
            # con bi TelegramClient cham nhip 1.2s, nen mot ban ghi vai phut
            # (hang chuc segment) mat nhieu phut chi de ngoi doi -- do chinh la
            # cam giac "bam Stop xong treo hon 10 phut". Bay gio N upload chay
            # cung luc (TELEGRAM_UPLOAD_CONCURRENCY) va client tu gian nhip khi
            # Telegram tra 429, nen thong luong cao hon nhieu lan ma van an toan.
            upload_concurrency = max(
                1, int(getattr(settings, "telegram_upload_concurrency", 1))
            )
            if settings.storage_backend != "telegram":
                # Local/S3 khong co gioi han rate cua Bot API; giu tuan tu de
                # khong doi hanh vi da on dinh cua hai backend nay.
                upload_concurrency = 1
            slots = asyncio.Semaphore(upload_concurrency)
            progress_lock = asyncio.Lock()
            done_count = 0

            # Upload any CMAF init segments (`init.mp4`, `init_NNNNN.mp4`) before
            # media fragments and the playlist so players never hit 404 on #EXT-X-MAP.
            # Names proven durable on storage: uploaded in a previous
            # attempt (state="uploaded" + file_id) or uploaded just now.
            # The completeness assert below refuses to publish a playlist
            # referencing anything outside this set.
            stored_names: set[str] = set(uploaded_names)
            local_inits = await asyncio.to_thread(hls_init_files, sdir)
            for init_name in local_inits:
                if init_name in uploaded_names:
                    continue
                init_path = os.path.join(sdir, init_name)
                if await asyncio.to_thread(os.path.isfile, init_path):
                    await storage.upload_file(
                        init_path,
                        f"{base}/{init_name}",
                        "video/mp4",
                        chat_id=user_chat_id,
                        bot_token=user_bot_token,
                    )
                    stored_names.add(init_name)

            # Systemic Telegram failure (flood/circuit/transport): stop the
            # rest of the batch from even calling storage. Without this,
            # gather() walks every queued segment through upload_file and
            # records a DB failure per segment during one outage, holding
            # the single postprocess slot. Skipped segments stay on scratch;
            # the durable retry uploads only the missing ones.
            systemic_abort = asyncio.Event()
            systemic_abort_logged = False

            async def _upload_segment(name: str) -> None:
                nonlocal bytes_done, done_count, last_written_done, last_written_time, systemic_abort_logged
                seg_path = os.path.join(sdir, name)
                seg_size = _seg_size(name)
                seg_mime = "video/iso.segment" if name.lower().endswith(".m4s") else "video/mp2t"
                async with slots:
                    if systemic_abort.is_set() and name not in uploaded_names:
                        if not systemic_abort_logged:
                            systemic_abort_logged = True
                            log.warning(
                                "finalize.upload_batch_aborted_systemic",
                                session_id=str(session_id),
                                remaining_segments=total - done_count,
                            )
                    elif name in uploaded_names:
                        # Lan thu truoc da upload thanh cong segment nay: bo qua
                        # de retry la idempotent (khong gui lai Telegram, khong
                        # tinh nhip 429). Van dem vao progress o duoi.
                        pass
                    elif os.path.exists(seg_path):
                        try:
                            await storage.upload_file(
                                seg_path, f"{base}/{name}", seg_mime, chat_id=user_chat_id, bot_token=user_bot_token
                            )
                        except (
                            TelegramFloodWaitError,
                            TelegramTransportError,
                        ):
                            systemic_abort.set()
                            raise
                        stored_names.add(name)
                        if (
                            settings.stream_upload_enabled
                            and settings.stream_upload_delete_after
                            and name != probe_name
                        ):
                            # Giai phong scratch ngay: khong co ly do giu lai mot
                            # ban sao sau khi object da nam an toan tren storage.
                            try:
                                os.remove(seg_path)
                            except OSError:
                                pass
                    else:
                        # Not on disk and not proven uploaded (no row, or a
                        # pending/failed/uploading row, or uploaded without
                        # file_id). remote_sizes alone is NOT proof of
                        # storage. The completeness assert after the batch
                        # turns this into a retryable failure instead of a
                        # silently holed "completed" playlist.
                        log.error(
                            "finalize.segment_missing", name=name, session_id=str(session_id)
                        )

                async with progress_lock:
                    bytes_done += seg_size
                    done_count += 1
                    index = done_count
                    now = time.monotonic()

                    if (
                        (index - last_written_done >= PROGRESS_SEGMENT_STRIDE)
                        or (now - last_written_time >= PROGRESS_MIN_INTERVAL_SECONDS)
                        or (index == total)
                    ):
                        await update_progress(
                            session_id,
                            "uploading",
                            index,
                            total,
                            bytes_done,
                            total_bytes,
                            attempt=attempt,
                        )
                        last_written_done = index
                        last_written_time = now

                    if index % 25 == 0 or index == total:
                        log.info(
                            "finalize.upload_progress",
                            session_id=str(session_id),
                            uploaded=index,
                            total=total,
                        )

            # return_exceptions=True: 1 segment lỗi mạng/flood thoáng qua không
            # được fail-fast cả batch 1800 segment; các upload còn lại vẫn xong
            # và retry idempotent lần sau chỉ up phần thiếu (uploaded_names).
            _results = await asyncio.gather(
                *(_upload_segment(name) for name in segments),
                return_exceptions=True,
            )
            _errors = [r for r in _results if isinstance(r, BaseException)]
            if _errors:
                # Khong de task thumbnail mo coi chay tiep tren scratch khi
                # batch da abort (flood/circuit) va lease sap duoc nha.
                thumb_task.cancel()
                await asyncio.gather(thumb_task, return_exceptions=True)
            else:
                thumb, thumb_key, thumb_type, thumb_ok, probe = await thumb_task
                if (
                    probe_name
                    and probe_name in stored_names
                    and settings.stream_upload_enabled
                    and settings.stream_upload_delete_after
                ):
                    try:
                        os.remove(os.path.join(sdir, probe_name))
                    except OSError:
                        pass
            if _errors:
                _floods = [e for e in _errors if isinstance(e, TelegramFloodWaitError)]
                if _floods:
                    # Ném flood đầu tiên để handler TelegramFloodWaitError bên
                    # ngoài pause + schedule retry đúng nhịp Telegram.
                    raise _floods[0]
                _fatal = [e for e in _errors if not isinstance(e, Exception)]
                if _fatal:
                    raise _fatal[0]
                # Lỗi lẻ (timeout/connection): giữ progress đã up, raise 1 lần
                # để retry toàn phiên ở lần sau thay vì im lặng coi như xong.
                raise RuntimeError(
                    f"{len(_errors)}/{len(segments)} segments failed; first: {_errors[0]!r}"
                ) from _errors[0]
            # Completeness assert: every segment/init the final playlist
            # references must be proven stored. On Telegram that proof is
            # stored_names (uploaded+file_id, or uploaded in this run). On
            # local/S3 there is no object row to consult and a previous
            # attempt may already have moved the file off scratch, so only
            # Telegram can distinguish "stored earlier" from "lost".
            if (settings.storage_backend or "").strip().lower() == "telegram":
                referenced = playlist_segments(sdir) + playlist_init_names(sdir)
                missing = [n for n in referenced if n not in stored_names]
                if missing:
                    # Scoped keys only: a bare ``seg_00001.ts``/``init.mp4``
                    # object could belong to another session and must not
                    # prove this session's segment is stored.
                    async with session_scope() as _db:
                        bare_rows = (
                            await _db.execute(
                                select(TelegramObject.storage_key).where(
                                    TelegramObject.storage_key.in_(
                                        [f"{base}/{n}" for n in missing]
                                        + [f"{session_id}/{n}" for n in missing]
                                    ),
                                    TelegramObject.state == "uploaded",
                                    TelegramObject.file_id.is_not(None),
                                )
                            )
                        ).scalars().all()
                    proven = {key.rsplit("/", 1)[-1] for key in bare_rows}
                    missing = [n for n in missing if n not in proven]
                if missing:
                    log.error(
                        "finalize.incomplete_segments",
                        session_id=str(session_id),
                        missing_count=len(missing),
                        missing_sample=missing[:5],
                    )
                    raise RuntimeError(
                        f"finalize incomplete: {len(missing)} playlist segments "
                        f"not stored (first: {missing[0]})"
                    )
            # The playlist goes LAST on purpose: its presence is what makes the
            # recording discoverable, so publishing it before every segment is
            # stored would expose a manifest with 404-ing segments.
            await update_progress(
                session_id, "finalizing", total, total, total_bytes, total_bytes,
                attempt=attempt,
            )
            await storage.upload_file(
                playlist, video_key, "application/vnd.apple.mpegurl", chat_id=user_chat_id, bot_token=user_bot_token
            )
            if thumb_ok:
                thumb_ok = await _upload_thumbnail_safely(
                    storage,
                    thumb,
                    thumb_key,
                    thumb_type,
                    user_chat_id=user_chat_id,
                    user_bot_token=user_bot_token,
                    session_id=session_id,
                )

            # Storyboard sprite sheet cho scrubbing preview. Chay SAU khi playlist
            # + toan bo segment da nam tren storage: do la luc duy nhat mot playlist
            # doc duoc ca ban ghi (segment tren scratch da bi streaming upload xoa
            # dan tu luc ghi). That bai thi bo qua -- VTT tu roi ve thumbnail tinh.
            _sb_backend = (settings.storage_backend or "").strip().lower()
            sb_upload_kwargs = (
                {"chat_id": user_chat_id, "bot_token": user_bot_token}
                if _sb_backend == "telegram"
                else {}
            )
            sb_path, sb_key, sb_ok = await make_storyboard(
                storage, base, video_key, duration, settings
            )
            if sb_ok:
                try:
                    await storage.upload_file(sb_path, sb_key, "image/jpeg", **sb_upload_kwargs)
                    await mirror_thumbnail_to_r2(settings, sb_path, sb_key, "image/jpeg")
                    storyboard_key = sb_key
                except Exception as exc:  # noqa: BLE001
                    log.warning(
                        "finalize.storyboard_upload_failed",
                        err=str(exc),
                        session_id=str(session_id),
                    )
                finally:
                    try:
                        os.remove(sb_path)
                    except OSError:
                        pass

            media_format = "hls"
            segment_count = len(segments)
            size_bytes = total_bytes
        else:
            # ---- Legacy mkv path: unchanged behaviour ----
            remux_timeout = float(getattr(settings, "ffmpeg_remux_timeout_seconds", 3600.0))
            final_mp4 = os.path.join(sdir, "final.mp4")
            if len(parts) == 1:
                part_file = os.path.join(sdir, parts[0])
                await run(
                    ["ffmpeg", "-y", "-i", part_file, "-c", "copy", "-movflags", "+faststart", final_mp4],
                    timeout=remux_timeout,
                )
            else:
                concat_path = os.path.join(sdir, "parts.txt")
                await asyncio.to_thread(write_concat_file, concat_path, parts, sdir)
                await run(
                    ["ffmpeg", "-y", "-f", "concat", "-safe", "0", "-i", concat_path, "-c", "copy", "-movflags", "+faststart", final_mp4],
                    timeout=remux_timeout,
                )

            probe = await ffprobe(
                final_mp4, timeout=float(getattr(settings, "ffprobe_timeout_seconds", 60.0))
            )
            duration = int(probe["duration"])
            seek = max(int(duration * 0.1), 0)
            thumb, thumb_key, thumb_type, thumb_ok = await make_thumbnail(
                sdir, base, final_mp4, settings, seek=seek
            )

            video_key = f"{base}/final.mp4"
            await update_progress(session_id, "finalizing", 0, 1, 0, os.path.getsize(final_mp4) if os.path.exists(final_mp4) else 0, attempt=attempt)
            upload = await storage.upload_file(
                final_mp4, video_key, "video/mp4", chat_id=user_chat_id, bot_token=user_bot_token
            )
            if thumb_ok:
                thumb_ok = await _upload_thumbnail_safely(
                    storage,
                    thumb,
                    thumb_key,
                    thumb_type,
                    user_chat_id=user_chat_id,
                    user_bot_token=user_bot_token,
                    session_id=session_id,
                )

            media_format = "mp4"
            segment_count = 0
            size_bytes = upload.size_bytes
            await update_progress(session_id, "finalizing", 1, 1, size_bytes, size_bytes, attempt=attempt)

        master_manifest_body: str | None = None
        if is_hls and await asyncio.to_thread(os.path.isfile, playlist):
            try:
                def _read_pl(path: str) -> str:
                    with open(path, encoding="utf-8", errors="ignore") as fh:
                        return fh.read()
                master_manifest_body = await asyncio.to_thread(_read_pl, playlist)
            except OSError:
                master_manifest_body = None

        from apps.postprocess_worker.window_finalize import (
            finalize_session_recordings_for_windows,
        )

        created_files = await finalize_session_recordings_for_windows(
            session_id,
            target_id=target_id,
            master_storage_key=video_key,
            master_manifest_body=master_manifest_body,
            master_thumb_key=thumb_key if thumb_ok else None,
            master_storyboard_key=storyboard_key,
            master_file_size=size_bytes,
            master_duration=duration,
            master_resolution=probe["resolution"],
            master_video_codec=probe["video_codec"],
            master_audio_codec=probe["audio_codec"],
            master_format=media_format,
            master_segment_count=segment_count,
            # db_scope mac dinh cua window_finalize la write_session_scope
            # cho cac doan DB ngan (mirror S3 tu dung session_scope).
        )

        async with write_session_scope() as session:
            # Terminal transition fenced by attempt: if a newer attempt has
            # taken over (retry_count moved on), it owns completion.
            completed_result = await session.execute(
                update(RecordingSession)
                .where(
                    RecordingSession.id == session_id,
                    RecordingSession.status == "finalizing",
                    RecordingSession.retry_count == attempt,
                )
                .values(
                    status="completed",
                    phase="done",
                    progress_done=segment_count if media_format == "hls" else 1,
                    progress_total=segment_count if media_format == "hls" else 1,
                    progress_bytes_done=size_bytes,
                    progress_bytes_total=size_bytes,
                    progress_updated_at=datetime.now(UTC),
                    next_retry_at=None,
                )
            )
            non_clip_file_ids = [
                rf.id
                for rf in created_files
                if not rf.storage_key.rsplit("/", 1)[-1].startswith("clip_")
            ]
            if (completed_result.rowcount or 0) != 1:
                log.warning(
                    "finalize.completed_cas_rejected",
                    session_id=str(session_id),
                    attempt=attempt,
                )
                return
            notify_user_ids: list[UUID] = []
            if non_clip_file_ids:
                notify_user_ids = list(
                    (
                        await session.execute(
                            select(UserRecording.user_id)
                            .where(UserRecording.recording_file_id.in_(non_clip_file_ids))
                            .distinct()
                        )
                    )
                    .scalars()
                    .all()
                )

        completed_committed = True
        recordings_finished_total.labels(platform=platform_code, result="completed").inc()
        if notify_user_ids:
            await dispatch_event(
                EventType.RECORDING_FINISHED.value,
                target_id,
                {"session_id": str(session_id), "storage_key": video_key, "duration_seconds": duration},
                user_ids=notify_user_ids,
            )
        log.info(
            "finalize.completed",
            session_id=str(session_id),
            duration=duration,
            format=media_format,
            segments=segment_count,
        )

        # Best-effort low ABR rendition enqueue (gated off by default).
        try:
            from apps.postprocess_worker.low_rendition import enqueue_low_rendition

            for rf in created_files:
                await enqueue_low_rendition(rf.id, settings)
        except Exception as low_exc:  # noqa: BLE001
            log.warning("finalize.low_rendition_enqueue_error", err=str(low_exc))

        # Best-effort open-standard S3 BYOS archive mirror (before scratch cleanup so
        # any locally cached segments/manifests upload directly with zero re-download).
        try:
            from packages.storage.s3_byos import mirror_recording_to_user_s3

            async with session_scope() as mirror_session:
                for rf in created_files:
                    await mirror_recording_to_user_s3(
                        mirror_session,
                        rf,
                        local_scratch_dir=sdir,
                    )
        except Exception as mirror_exc:  # noqa: BLE001
            log.warning("finalize.s3_byos_mirror_error", session_id=str(session_id), err=str(mirror_exc))

        # Only clean up scratch directory after successful upload & DB commit.
        # With a slow archive tier (Telegram) this line is the last safety net:
        # if any object is still not in state 'uploaded', keep the scratch copy
        # so a retry can finish the job instead of losing the footage.
        if await storage_upload_complete(storage, base):
            # to_thread: xoa hang nghin segment la IO dia dong loat, chay dong
            # bo tren event loop se chan toan bo vong lap khac cua worker.
            await asyncio.to_thread(shutil.rmtree, sdir, True)
        else:
            log.warning("finalize.scratch_retained", session_id=str(session_id), reason="archive_incomplete")

        # Best-effort post-finalize prewarm: warm the opening HLS window into
        # tg_cache under the shared cache accounting/eviction budget so the
        # first playback after finalize doesn't pay cold Telegram fetches.
        if is_hls:
            await prewarm_finalized_recording(
                storage, video_key, settings, session_id=session_id
            )
    except asyncio.CancelledError:
        # Shutdown/deploy giua finalize: nha lease bang fencing + persist
        # next_retry_at gan, roi re-raise. Queue ack o jobs.py khong lam mat
        # viec vi sweeper se enqueue lai khi den han. Refund attempt: cancel
        # la su kien ha tang, khong phai loi cua ban ghi.
        if attempt >= 1 and not completed_committed:
            delay = float(
                getattr(
                    settings,
                    "finalize_cancel_retry_delay_seconds",
                    DEFAULT_CANCEL_RETRY_DELAY_SECONDS,
                )
            )
            next_retry = compute_next_retry_at(datetime.now(UTC), delay)
            try:
                # shield: mot cancel thu hai (shutdown gap) khong duoc cat
                # ngang viec nha lease/persist lich retry.
                released = await asyncio.shield(
                    release_finalize_lease(
                        session_id,
                        "finalize cancelled (worker shutdown/restart)",
                        attempt=attempt,
                        next_retry_at=next_retry,
                        refund_attempt=True,
                    )
                )
            except asyncio.CancelledError:
                released = False
                log.warning(
                    "finalize.cancel_release_interrupted",
                    session_id=str(session_id),
                    attempt=attempt,
                )
                raise
            log.warning(
                "finalize.cancelled_retry_scheduled",
                session_id=str(session_id),
                attempt=attempt,
                released=released,
                next_retry_at=next_retry.isoformat(),
            )
        raise
    except TelegramFloodWaitError as exc:
        if completed_committed:
            log.warning(
                "finalize.post_commit_error_ignored",
                session_id=str(session_id),
                err=str(exc),
            )
            return
        # Telegram dang flood-limit tai khoan bot (co the keo dai hang gio):
        # day la TAM DUNG, khong phai mot lan thu that bai — khong tang attempt,
        # khong danh dau failed. Nha lease va lich thu lai; sau khi nut lu cat,
        # luot thu tiep se upload phan con thieu (idempotent retry) nhu binh thuong.
        #
        # Tran cua viec pause vo han: mot session o trang thai "finalizing"
        # giu target qua partial unique index — poller se KHONG mo session moi
        # cho target do. Neu flood keo dai qua lau (session da ket thuc ghi tu
        # nhieu gio), tu bo session de nha target; cac segment da tren storage
        # con lai do reconcile co co hoi do lai tu scratch.
        async with session_scope() as session:
            rec_row = await session.get(RecordingSession, session_id)
            ended_at = rec_row.ended_at if rec_row is not None else None
        finalizing_for_hours = (
            (datetime.now(UTC) - ended_at.replace(tzinfo=UTC)).total_seconds() / 3600.0
            if ended_at is not None
            else 0.0
        )
        give_up_hours = float(
            getattr(settings, "finalize_max_finalizing_hours", 12.0)
        )
        if finalizing_for_hours >= give_up_hours:
            log.error(
                "finalize.flood_wait_give_up",
                session_id=str(session_id),
                finalizing_for_hours=round(finalizing_for_hours, 1),
                retry_after=int(exc.retry_after),
            )
            applied = (
                await fail_session(
                    session_id,
                    f"telegram flood wait exceeded {give_up_hours:.0f}h finalize window;"
                    " partial segments already on storage, target released for new sessions",
                    attempt=attempt,
                )
                if attempt >= 1
                else False
            )
            if applied:
                recordings_finished_total.labels(
                    platform=platform_code, result="failed"
                ).inc()
                await dispatch_event(
                    EventType.RECORDING_FAILED.value,
                    target_id,
                    {
                        "session_id": str(session_id),
                        "error": "telegram flood wait finalize timeout",
                    },
                )
            return
        log.warning(
            "finalize.flood_wait_paused",
            session_id=str(session_id),
            retry_after=int(exc.retry_after),
            attempt=attempt,
        )
        # Ton trong retry_after DAY DU (truoc day cap 600s khien sweeper/
        # sleep-task requeue truoc han flood, dot attempt va keo dai limit).
        # Tran duy nhat la finalize_max_finalizing_hours o tren + sweeper.
        delay = max(
            float(exc.retry_after),
            float(getattr(settings, "finalize_retry_delay_seconds", 30.0)),
        )
        next_retry = compute_next_retry_at(datetime.now(UTC), delay)
        await release_finalize_lease(
            session_id,
            f"telegram flood wait ({int(exc.retry_after)}s)",
            attempt=attempt,
            next_retry_at=next_retry,
            refund_attempt=True,
        )
        log.info(
            "finalize.flood_retry_scheduled",
            session_id=str(session_id),
            attempt=attempt,
            delay_seconds=delay,
            next_retry_at=next_retry.isoformat(),
        )
        recordings_finished_total.labels(
            platform=platform_code, result="retry_scheduled"
        ).inc()
    except Exception as exc:  # noqa: BLE001
        if completed_committed:
            # Webhook/mirror/scratch-cleanup/prewarm failures after the
            # completed commit are best-effort side effects; they must not
            # release the lease, schedule a retry, or flip the recording
            # back to failed.
            log.warning(
                "finalize.post_commit_error_ignored",
                session_id=str(session_id),
                err=str(exc),
                attempt=attempt,
            )
            return
        # exc_info giu lai toan bo cause chain: truoc day chi co str(exc) nen
        # nguyen nhan goc cua dung mot loi can debug nhat he thong bi mat.
        log.error(
            "finalize.error",
            session_id=str(session_id),
            err=str(exc),
            attempt=attempt,
            exc_info=True,
        )
        max_attempts = int(getattr(settings, "finalize_max_attempts", 5))
        infra_error = is_finalize_infra_error(exc)
        if attempt == 0:
            # Loi truoc khi claim (DB locked, target/platform hong...):
            # chua so huu lease nen khong duoc fail session cua attempt/
            # owner khac. Sweeper se dua lai vao hang doi; tran gio
            # finalize_max_finalizing_hours chan vong lap vo han.
            log.warning(
                "finalize.pre_claim_error_deferred",
                session_id=str(session_id),
                err=str(exc),
            )
            return
        if attempt >= 1 and (attempt < max_attempts or infra_error):
            # Con duoc phep thu lai: nha lease (de lan thu sau vuot qua CAS)
            # + persist next_retry_at theo backoff mu + jitter. Sweeper
            # enqueue lai khi den han; restart/queue-day khong mat lich.
            # Loi ha tang duoc refund attempt (tran gio o sweeper chan vong
            # vo han). Footage van nguyen tren scratch + segment da upload
            # khong bi gui lai.
            delay = _retry_delay_from_settings(settings, attempt)
            next_retry = compute_next_retry_at(datetime.now(UTC), delay)
            await release_finalize_lease(
                session_id,
                str(exc),
                attempt=attempt,
                next_retry_at=next_retry,
                refund_attempt=infra_error,
            )
            log.info(
                "finalize.retry_scheduled",
                session_id=str(session_id),
                attempt=attempt,
                infra_error=infra_error,
                delay_seconds=round(delay, 1),
                next_retry_at=next_retry.isoformat(),
            )
            recordings_finished_total.labels(
                platform=platform_code, result="retry_scheduled"
            ).inc()
        else:
            # Het so lan thu (hoac loi xay ra truoc khi claim): that bai vinh
            # vien. Webhook RECORDING_FAILED chi phat o day -- truoc day moi
            # lan exception deu phat, spam webhook khi dang thu lai.
            applied = await fail_session(session_id, str(exc), attempt=attempt)
            if applied:
                recordings_finished_total.labels(
                    platform=platform_code, result="failed"
                ).inc()
                await dispatch_event(
                    EventType.RECORDING_FAILED.value,
                    target_id,
                    {"session_id": str(session_id), "error": str(exc)},
                )
    finally:
        postprocess_duration_seconds.observe(time.monotonic() - started)


async def scratch_sweeper_loop() -> None:
    """Xoa thu muc scratch mo coi: phien da ket thuc nhung thu muc con sot.

    finalize_session() chi rmtree khi upload thanh cong tron ven. Moi nhanh
    khac -- phien that bai, ffmpeg khong ra byte nao, worker bi khoi dong lai
    giua chung -- deu de lai thu muc nam do vinh vien. Tren o dia nho cua VPS
    day la mot vet ro ri cham nhung khong bao gio tu lanh.
    """
    settings = get_settings()
    root = settings.recorder_local_scratch_dir
    max_age = settings.scratch_max_age_hours * 3600
    def _scan_expired_scratch() -> list[tuple[str, UUID, float]]:
        names = os.listdir(root)
        found: list[tuple[str, UUID, float]] = []
        for name in names:
            path = os.path.join(root, name)
            if not os.path.isdir(path):
                continue
            try:
                session_uuid = UUID(name)
            except ValueError:
                continue
            try:
                age = time.time() - os.path.getmtime(path)
            except OSError:
                continue
            if age < max_age:
                continue
            # Carry each directory's own age into the second pass. Reusing the
            # loop-local `age` there would apply the LAST candidate's age to
            # every session, deleting freshly-failed recordings too early.
            found.append((path, session_uuid, age))
        return found

    while True:
        await asyncio.sleep(settings.scratch_sweep_interval_seconds)
        try:
            candidates = await asyncio.to_thread(_scan_expired_scratch)
        except OSError:
            continue
        if not candidates:
            continue
        removed = 0
        for path, session_uuid, age in candidates:
            try:
                async with session_scope() as session:
                    row = await session.get(RecordingSession, session_uuid)
                    status = row.status if row is not None else None
            except Exception as exc:  # noqa: BLE001
                log.warning("scratch_sweep.db_error", err=str(exc))
                continue
            # Chi xoa khi phien da ket thuc han (hoac ban ghi khong con ton
            # tai). Mot phien dang ghi thi thu muc phai duoc giu nguyen.
            #
            # Rieng phien "failed": scratch la ban sao CUOI CUNG cua footage
            # (co the da co mot phan segment tren storage ma finalize khong
            # hoan tat). Truoc day no bi xoa sau scratch_max_age_hours mac
            # dinh (6h) -- dung luc can cuu du lieu thu cong thi mat sach.
            # Cho phep lau hon dai de co cua so canh bao/cuu hoat.
            if status == "failed":
                if age < settings.scratch_failed_max_age_hours * 3600:
                    continue
            elif status not in (None, "completed"):
                continue
            try:
                await asyncio.to_thread(shutil.rmtree, path, True)
                removed += 1
            except Exception as exc:  # noqa: BLE001
                log.warning("scratch_sweep.rmtree_failed", path=path, err=str(exc))
        if removed:
            log.info("scratch_sweep.done", removed=removed)


async def storage_upload_complete(storage: object, base: str) -> bool:
    if not getattr(storage, "supports_local_path", True) and hasattr(storage, "client"):
        # Khớp cả key master "<platform>/<user>/<sid>/%" lẫn key trần
        # "<sid>/%" của edge worker (xem uploaded_objects).
        sid = base.rsplit("/", 1)[-1]
        cond = or_(
            storage_key_prefix_filter(TelegramObject.storage_key, f"{base}/"),
            storage_key_prefix_filter(TelegramObject.storage_key, f"{sid}/"),
        )
        async with session_scope() as session:
            stmt_total = select(func.count(TelegramObject.id)).where(cond)
            res_total = await session.execute(stmt_total)
            total_count = res_total.scalar() or 0
            if total_count == 0:
                return False

            stmt = select(func.count(TelegramObject.id)).where(
                cond,
                TelegramObject.state != "uploaded",
                TelegramObject.state != "deleted",
            )
            res = await session.execute(stmt)
            count = res.scalar() or 0
            return count == 0
    return True
