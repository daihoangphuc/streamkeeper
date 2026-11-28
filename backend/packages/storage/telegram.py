"""Telegram Bot storage backend."""
from __future__ import annotations

import asyncio
import hashlib
import os
import shutil
from typing import Any, NamedTuple

from sqlalchemy import func, select

from packages.core.logging import get_logger
from packages.core.settings import Settings
from packages.db.models import TelegramObject
from packages.db.session import session_scope
from packages.media_errors import SubprocessFailedError, SubprocessTimeoutError
from packages.storage import cache_accounting
from packages.storage.base import UploadResult
from packages.storage.signing import SignedUrlMixin
from packages.storage.telegram_client import TelegramClient

log = get_logger(__name__)


async def _get_duration(path: str, *, timeout: float = 60.0) -> float:
    """Probe duration cua mot segment; tra ve 0.0 khi khong doc duoc.

    0.0 la gia tri "khong biet", khong phai "khong co thoi luong": caller dung
    no de tinh thoi diem cat khi tach segment qua lon. Truoc day ham nay nuot
    moi exception gom ca truong hop ffprobe khong ton tai, bien mot segment
    qua gioi han thanh hang tram manh 1 giay vi t = duration*ceiling/size bi
    keo xuong clamp 1s. Bay gio loi subprocess that su (timeout, khong co
    binary) duoc nem len de caller nhin thay.
    """
    cmd = [
        "ffprobe", "-v", "error", "-show_entries", "format=duration",
        "-of", "default=noprint_wrappers=1:nokey=1", path
    ]
    proc = await asyncio.create_subprocess_exec(
        *cmd, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE
    )
    try:
        out, _ = await asyncio.wait_for(proc.communicate(), timeout=timeout)
    except asyncio.TimeoutError:
        if proc.returncode is None:
            try:
                proc.kill()
            except ProcessLookupError:
                pass
            await proc.wait()
        raise SubprocessTimeoutError(f"ffprobe timed out after {timeout:.0f}s on {path}") from None
    raw = out.decode().strip()
    if proc.returncode != 0 and not raw:
        raise SubprocessFailedError(f"ffprobe failed ({proc.returncode}) on {path}")
    try:
        return float(raw)
    except ValueError:
        # ffprobe chay OK nhung khong doc duoc duration (stream hong) -- day la
        # dung nghia "khong biet", giu hanh vi cu de caller tu clamp.
        return 0.0


def _rewrite_manifest_on_split(manifest_path: str, orig_name: str, parts: list[tuple[str, float]]):
    if not os.path.exists(manifest_path):
        return
    with open(manifest_path, "r", encoding="utf-8") as f:
        content = f.read()

    lines = content.splitlines()
    new_lines = []
    i = 0
    while i < len(lines):
        line = lines[i]
        if line.strip() == orig_name:
            if new_lines and new_lines[-1].startswith("#EXTINF:"):
                new_lines.pop()
                for part_name, part_dur in parts:
                    new_lines.append(f"#EXTINF:{part_dur:.6f},")
                    new_lines.append(part_name)
            else:
                new_lines.append(line)
        else:
            new_lines.append(line)
        i += 1

    with open(manifest_path, "w", encoding="utf-8") as f:
        f.write("\n".join(new_lines) + "\n")


# Helper function to calculate SHA-256 synchronously: _calc_sha256_sync
def _calc_sha256_sync(file_path: str) -> str:
    sha = hashlib.sha256()
    with open(file_path, "rb") as f:
        while True:
            chunk = f.read(1024 * 1024)
            if not chunk:
                break
            sha.update(chunk)
    return sha.hexdigest()


class _PendingDelete(NamedTuple):
    row_id: int
    storage_key: str
    file_id: str | None
    chat_id: int | str | None
    message_id: int | None


class TelegramStorage(SignedUrlMixin):
    supports_local_path: bool = False

    # Bot API getFile refuses anything above 20 MB. 18 leaves margin for the
    # mpegts muxer overhead that ffmpeg adds when re-segmenting.
    MAX_OBJECT_BYTES: int = 18 * 1024 * 1024

    def __init__(self, settings: Settings):
        self.settings = settings
        self._secret = (self.settings.secret_key or "change-me").encode("utf-8")
        self._expiry = self.settings.s3_presign_expiry_seconds
        self.client = TelegramClient(self.settings)
        self.cache_dir = self.settings.telegram_cache_dir

    def cache_path_for(self, key: str) -> str:
        """Duong dan cache dia cho mot storage key (API cong khai).

        Routers truoc day goi truc tiep `_get_cache_path` -- mot ten private
        cua storage class. Day la alias cong khai; `_get_cache_path` van giu
        de tuong thich voi cac caller noi bo va test cu.
        """
        return self._get_cache_path(key)

    def _get_cache_path(self, key: str) -> str:
        """Cache layout MIRRORS the storage key: ``cache_dir/<key>``.

        Kept 1:1 so Caddy can serve cached objects straight off the disk with a
        plain ``file_server`` (the same volume is mounted there, mapping
        ``/media/<key>`` -> ``<cache_dir>/<key>``). The old sha256-hashed layout
        was opaque to any reverse proxy, so even a cache hit had to be streamed
        through Python.

        The change is transparent to readers (cache is rebuild-on-miss); stale
        files from the hashed layout simply age out via the atime eviction.
        """
        return os.path.join(self.cache_dir, *self._safe_key_parts(key))

    @staticmethod
    def _safe_key_parts(key: str) -> list[str]:
        """Validate a storage key before it becomes a filesystem path.

        Keys are server-generated, but they arrive here from URLs, so fail
        closed on anything that could escape the cache dir.
        """
        clean = key.strip("/")
        if not clean or "\\" in clean:
            raise ValueError(f"unsafe storage key: {key!r}")
        parts = clean.split("/")
        if any(part in ("", ".", "..") for part in parts):
            raise ValueError(f"unsafe storage key: {key!r}")
        return parts

    async def ensure_bucket(self) -> None:
        await asyncio.to_thread(os.makedirs, self.cache_dir, exist_ok=True)

    async def _upload_single(
        self,
        path: str,
        key: str,
        content_type: str,
        size: int | None = None,
        sha: str | None = None,
        chat_id: str | None = None,
        bot_token: str | None = None,
    ) -> UploadResult:
        # size/sha do caller truyền xuống khi đã tính rồi: băm lại một file
        # segment lần thứ hai là gấp đôi CPU trên VPS 1 nhân đang vừa ghi hình
        # vừa upload.
        if size is None:
            size = await asyncio.to_thread(os.path.getsize, path)
        if sha is None:
            if key.endswith(".ts"):
                sha = None
            else:
                sha = await asyncio.to_thread(_calc_sha256_sync, path)

        async with session_scope() as session:
            stmt = select(TelegramObject).where(TelegramObject.storage_key == key)
            res = await session.execute(stmt)
            obj = res.scalar_one_or_none()
            if not obj:
                obj = TelegramObject(storage_key=key)
            obj.size_bytes = size
            obj.sha256 = sha
            obj.content_type = content_type
            obj.state = "uploading"
            session.add(obj)

        filename = key.rsplit("/", 1)[-1]
        try:
            send_kwargs = {}
            archive_chats = getattr(self.client, "_archive_chats", []) or []
            chosen_chat_id = chat_id
            if chosen_chat_id is None and len(archive_chats) > 1:
                chosen_chat_id = self.client.choose_chat_id(key)
            if chosen_chat_id is not None:
                send_kwargs["chat_id"] = chosen_chat_id
            if bot_token is not None:
                send_kwargs["bot_token"] = bot_token
            res_dict = await self.client.send_document(
                path, filename, content_type, **send_kwargs
            )

            async with session_scope() as session:
                stmt = select(TelegramObject).where(TelegramObject.storage_key == key)
                res = await session.execute(stmt)
                obj = res.scalar_one_or_none()
                if obj:
                    obj.file_id = res_dict["file_id"]
                    obj.message_id = res_dict["message_id"]
                    obj.chat_id = res_dict.get("chat_id") or chosen_chat_id or self.client._chat_id
                    obj.state = "uploaded"
                    session.add(obj)

            # Tiny immutable objects and the first N segments (~60s at 20s/seg) of any recording
            # are copied into the LRU cache at upload time and tracked in cache_accounting.
            early_limit = max(
                0, int(getattr(self.settings, "telegram_early_cache_segments", 3))
            )
            early_segments = tuple(f"seg_{i:05d}.ts" for i in range(early_limit))
            if key.endswith((".webp", ".jpg", ".jpeg", ".png", ".m3u8")) or (
                early_segments and key.endswith(early_segments)
            ):
                try:
                    cache_path = self._get_cache_path(key)
                    await asyncio.to_thread(
                        os.makedirs, os.path.dirname(cache_path), exist_ok=True
                    )
                    await asyncio.to_thread(shutil.copyfile, path, cache_path)
                    await asyncio.to_thread(cache_accounting.register, cache_path)
                except OSError as exc:
                    log.warning("telegram.cache_warm_copy_failed", key=key, error=str(exc))

            return UploadResult(key=key, size_bytes=size)
        except Exception as e:
            async with session_scope() as session:
                stmt = select(TelegramObject).where(TelegramObject.storage_key == key)
                res = await session.execute(stmt)
                obj = res.scalar_one_or_none()
                if obj:
                    obj.state = "failed"
                    obj.attempts += 1
                    obj.last_error = str(e)
                    session.add(obj)
            raise e

    async def upload_file(
        self,
        path: str,
        key: str,
        content_type: str,
        chat_id: str | None = None,
        bot_token: str | None = None,
        **kwargs: Any,
    ) -> UploadResult:
        size = await asyncio.to_thread(os.path.getsize, path)
        if key.endswith(".ts"):
            sha = None
        else:
            sha = await asyncio.to_thread(_calc_sha256_sync, path)

        # Check for deduplication
        if sha is not None:
            async with session_scope() as session:
                stmt = select(TelegramObject).where(
                    TelegramObject.sha256 == sha,
                    TelegramObject.size_bytes == size,
                    TelegramObject.state == "uploaded",
                    TelegramObject.file_id.isnot(None),
                ).limit(1)
                res = await session.execute(stmt)
                existing = res.scalar_one_or_none()
                if existing:
                    # Upsert key record
                    stmt2 = select(TelegramObject).where(TelegramObject.storage_key == key)
                    res2 = await session.execute(stmt2)
                    obj = res2.scalar_one_or_none()
                    if not obj:
                        obj = TelegramObject(storage_key=key)

                    obj.file_id = existing.file_id
                    obj.message_id = existing.message_id
                    obj.chat_id = existing.chat_id
                    obj.size_bytes = size
                    obj.sha256 = sha
                    obj.content_type = content_type
                    obj.state = "uploaded"
                    session.add(obj)

                    log.info("telegram.deduplicated", key=key, sha256=sha)
                    return UploadResult(key=key, size_bytes=size)

        # Check if oversized segment split is needed.
        # _split_oversized_segment must never call back into upload_file: ffmpeg
        # can only cut at keyframes, so a segment with a single keyframe comes
        # back as one part of the same size and the recursion never terminates.
        if size > self.MAX_OBJECT_BYTES and key.endswith(".ts"):
            async with session_scope() as session:
                stmt = select(TelegramObject).where(TelegramObject.storage_key == key)
                res = await session.execute(stmt)
                obj = res.scalar_one_or_none()
                if not obj:
                    obj = TelegramObject(storage_key=key)
                obj.size_bytes = size
                obj.sha256 = sha
                obj.content_type = content_type
                obj.state = "uploading"
                session.add(obj)

            return await self._split_oversized_segment(
                path, key, content_type, sha, chat_id=chat_id, bot_token=bot_token
            )

        return await self._upload_single(
            path, key, content_type, size=size, sha=sha, chat_id=chat_id, bot_token=bot_token
        )

    async def _split_oversized_segment(
        self,
        path: str,
        key: str,
        content_type: str,
        sha_orig: str | None = None,
        *,
        chat_id: str | None = None,
        bot_token: str | None = None,
    ) -> UploadResult:
        size = await asyncio.to_thread(os.path.getsize, path)
        duration = await _get_duration(path)

        import math
        t = math.floor(duration * 18.0 * 1024 * 1024 / size)
        if t < 1.0:
            t = 1.0

        dir_name = os.path.dirname(path)
        base_name = os.path.basename(path)
        part_prefix = base_name.rsplit(".", 1)[0]
        split_template = os.path.join(dir_name, f"{part_prefix}_p%02d.ts")

        cmd = [
            "ffmpeg", "-y", "-i", path, "-c", "copy",
            "-f", "segment", "-segment_time", str(t),
            "-segment_format", "mpegts", split_template
        ]

        proc = await asyncio.create_subprocess_exec(
            *cmd, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE
        )
        split_timeout = float(getattr(self.settings, "ffmpeg_remux_timeout_seconds", 3600.0) or 3600.0)
        try:
            stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=split_timeout)
        except TimeoutError:
            try:
                proc.kill()
            except ProcessLookupError:
                pass
            await proc.wait()
            raise SubprocessFailedError(f"ffmpeg split timed out after {split_timeout:.0f}s")
        if proc.returncode != 0:
            raise SubprocessFailedError(f"ffmpeg split failed ({proc.returncode}): {stderr.decode()[:400]}")

        import glob
        part_pattern = os.path.join(dir_name, f"{part_prefix}_p*.ts")
        part_paths = sorted(glob.glob(part_pattern))
        if not part_paths:
            raise RuntimeError(f"ffmpeg split succeeded but no parts were found for pattern {part_pattern}")

        try:
            parts = []
            for p_path in part_paths:
                p_name = os.path.basename(p_path)
                p_dur = await _get_duration(p_path)
                parts.append((p_name, p_dur))

            # Rewrite manifest
            manifest_path = os.path.join(dir_name, "index.m3u8")
            await asyncio.to_thread(_rewrite_manifest_on_split, manifest_path, base_name, parts)

            log.warning(
                "telegram.segment_split",
                key=key,
                parts=len(parts),
                original_mb=size / (1024 * 1024),
            )

            # Upload parts. Never recurse through upload_file here.
            total_size = 0
            key_dir = key.rsplit("/", 1)[0] if "/" in key else ""
            for p_name, _ in parts:
                part_key = f"{key_dir}/{p_name}" if key_dir else p_name
                p_path = os.path.join(dir_name, p_name)
                p_size = await asyncio.to_thread(os.path.getsize, p_path)
                if p_size > self.MAX_OBJECT_BYTES:
                    # ffmpeg could not cut any finer (single keyframe in the GOP).
                    # Refuse instead of looping: an unplayable archive is worse than
                    # a failed finalize, because the scratch copy is still on disk.
                    raise RuntimeError(
                        f"cannot split {key} below the {self.MAX_OBJECT_BYTES} byte Telegram"
                        f" limit: part {p_name} is still {p_size} bytes. Lower"
                        f" HLS_SEGMENT_SECONDS or force a shorter keyframe interval."
                    )
                res = await self._upload_single(
                    p_path, part_key, content_type, chat_id=chat_id, bot_token=bot_token
                )
                total_size += res.size_bytes
        finally:
            for p_path in part_paths:
                try:
                    if os.path.exists(p_path):
                        os.remove(p_path)
                except OSError:
                    pass

        # Mark parent key as uploaded in DB
        async with session_scope() as session:
            stmt = select(TelegramObject).where(TelegramObject.storage_key == key)
            res = await session.execute(stmt)
            obj = res.scalar_one_or_none()
            if obj:
                obj.state = "uploaded"
                obj.size_bytes = size
                obj.sha256 = sha_orig
                session.add(obj)

        return UploadResult(key=key, size_bytes=total_size)

    async def _delete_remote_if_orphaned(self, session, obj) -> None:
        """Delete the Telegram message only when no other live key points at it.

        Deduplication makes several storage_keys share one file_id, so a
        per-key refcount is the wrong unit: decrementing the *key* row to zero
        would delete a message another recording is still playing from.
        """
        if not (obj.file_id and obj.message_id and obj.chat_id):
            return
        stmt = select(func.count(TelegramObject.id)).where(
            TelegramObject.file_id == obj.file_id,
            TelegramObject.id != obj.id,
            TelegramObject.state != "deleted",
        )
        others = (await session.execute(stmt)).scalar() or 0
        if others == 0:
            await self.client.delete_message(obj.chat_id, obj.message_id)

    async def delete(self, *keys: str) -> None:
        for key in keys:
            if not key:
                continue

            cache_path = self._get_cache_path(key)
            if os.path.exists(cache_path):
                try:
                    await asyncio.to_thread(os.remove, cache_path)
                    await asyncio.to_thread(cache_accounting.unregister, cache_path)
                except Exception as exc:  # noqa: BLE001 - archive deletion remains best-effort
                    log.warning(
                        "telegram.cache_delete_failed",
                        key=key,
                        error_type=type(exc).__name__,
                    )

            if key.endswith(".m3u8"):
                prefix = self.prefix_of(key)
                async with session_scope() as session:
                    stmt = select(TelegramObject).where(
                        TelegramObject.storage_key.like(f"{prefix}/%"),
                        TelegramObject.state != "deleted",
                    )
                    res = await session.execute(stmt)
                    objects_to_delete = res.scalars().all()

                    pending_objects = [
                        _PendingDelete(
                            row_id=o.id,
                            storage_key=o.storage_key,
                            file_id=o.file_id,
                            chat_id=o.chat_id,
                            message_id=o.message_id,
                        )
                        for o in objects_to_delete
                    ]

                    file_ids = {o.file_id for o in pending_objects if o.file_id}
                    total_ref_counts = {}
                    if file_ids:
                        stmt_counts = select(TelegramObject.file_id, func.count(TelegramObject.id)).where(
                            TelegramObject.file_id.in_(list(file_ids)),
                            TelegramObject.state != "deleted"
                        ).group_by(TelegramObject.file_id)
                        res_counts = await session.execute(stmt_counts)
                        total_ref_counts = dict(res_counts.all())

                for item in pending_objects:
                    c_path = self._get_cache_path(item.storage_key)
                    if os.path.exists(c_path):
                        try:
                            await asyncio.to_thread(os.remove, c_path)
                            await asyncio.to_thread(cache_accounting.unregister, c_path)
                        except Exception as exc:  # noqa: BLE001 - continue deleting archive objects
                            log.warning(
                                "telegram.cache_delete_failed",
                                key=item.storage_key,
                                error_type=type(exc).__name__,
                            )

                local_counts = {}
                for item in pending_objects:
                    if item.file_id:
                        local_counts[item.file_id] = local_counts.get(item.file_id, 0) + 1

                orphans_by_chat: dict[int | str, list[_PendingDelete]] = {}
                non_orphan_ids = []

                for item in pending_objects:
                    if item.file_id:
                        db_ref = total_ref_counts.get(item.file_id, 0)
                        loc_ref = local_counts.get(item.file_id, 0)
                        if db_ref - loc_ref == 0:
                            if item.chat_id and item.message_id:
                                orphans_by_chat.setdefault(item.chat_id, []).append(item)
                                continue
                    non_orphan_ids.append(item.row_id)

                if non_orphan_ids:
                    async with session_scope() as session:
                        stmt_update = select(TelegramObject).where(TelegramObject.id.in_(non_orphan_ids))
                        res_update = await session.execute(stmt_update)
                        for o in res_update.scalars().all():
                            o.state = "deleted"
                            session.add(o)

                for chat_id, orphan_list in orphans_by_chat.items():
                    msg_to_items: dict[int, list[_PendingDelete]] = {}
                    for item in orphan_list:
                        if item.message_id is not None:
                            msg_to_items.setdefault(item.message_id, []).append(item)

                    unique_msg_ids = list(msg_to_items.keys())
                    chunks = [unique_msg_ids[i:i + 100] for i in range(0, len(unique_msg_ids), 100)]
                    for chunk in chunks:
                        delete_results = await self.client.delete_messages(chat_id, chunk)

                        success_row_ids = []
                        failed_items_with_err: list[tuple[_PendingDelete, str]] = []

                        for msg_id in chunk:
                            res = delete_results.get(msg_id, (False, "delete_messages failed"))
                            if isinstance(res, tuple):
                                is_deleted, err_desc = res
                            else:
                                is_deleted = bool(res)
                                err_desc = "delete_messages returned False" if not is_deleted else None

                            associated_items = msg_to_items.get(msg_id, [])
                            if is_deleted:
                                for item in associated_items:
                                    success_row_ids.append(item.row_id)
                            else:
                                err_msg = (err_desc or "delete_messages returned False")[:300]
                                for item in associated_items:
                                    failed_items_with_err.append((item, err_msg))
                                    log.warning(
                                        "telegram.delete_failed",
                                        storage_key=item.storage_key,
                                        message_id=item.message_id,
                                        error=err_msg,
                                    )

                        if success_row_ids:
                            async with session_scope() as session:
                                stmt_update = select(TelegramObject).where(TelegramObject.id.in_(success_row_ids))
                                res_update = await session.execute(stmt_update)
                                for o in res_update.scalars().all():
                                    o.state = "deleted"
                                    session.add(o)

                        if failed_items_with_err:
                            async with session_scope() as session:
                                # One SELECT for all failed rows instead of one per item
                                # (the list can hold every segment of a recording).
                                failed_ids = {item.row_id for item, _ in failed_items_with_err}
                                res_failed = await session.execute(
                                    select(TelegramObject).where(TelegramObject.id.in_(failed_ids))
                                )
                                failed_by_id = {o.id: o for o in res_failed.scalars().all()}
                                for item, err_msg in failed_items_with_err:
                                    o = failed_by_id.get(item.row_id)
                                    if o:
                                        o.attempts += 1
                                        o.last_error = err_msg
                                        session.add(o)
            else:
                async with session_scope() as session:
                    stmt = select(TelegramObject).where(
                        TelegramObject.storage_key == key,
                        TelegramObject.state != "deleted",
                    )
                    res = await session.execute(stmt)
                    obj = res.scalar_one_or_none()
                    if obj:
                        await self._delete_remote_if_orphaned(session, obj)
                        obj.state = "deleted"
                        session.add(obj)
