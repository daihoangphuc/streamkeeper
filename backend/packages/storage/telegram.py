"""Telegram Bot storage backend."""
from __future__ import annotations

import asyncio
import hashlib
import os
import shutil
import uuid
from typing import Any, NamedTuple

from sqlalchemy import func, select

from packages.core.hls import is_safe_hls_init
from packages.core.logging import _mask_string, get_logger
from packages.core.settings import Settings
from packages.db.models import TelegramObject
from packages.db.session import session_scope, storage_key_prefix_filter
from packages.media_errors import SubprocessFailedError, SubprocessTimeoutError
from packages.storage import cache_accounting
from packages.storage.base import UploadResult
from packages.storage.signing import SignedUrlMixin
from packages.storage.telegram_client import TelegramClient
from packages.storage.telegram_splitter import split_oversized_segment

log = get_logger(__name__)


async def _get_duration(path: str, *, timeout: float = 60.0) -> float:
    """Probe duration cua mot segment; tra ve 0.0 khi khong doc duoc."""
    cmd = [
        "ffprobe", "-v", "error", "-show_entries", "format=duration",
        "-of", "default=noprint_wrappers=1:nokey=1", "-i", path,
    ]
    proc = await asyncio.create_subprocess_exec(
        *cmd, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE
    )
    try:
        out, _ = await asyncio.wait_for(proc.communicate(), timeout=timeout)
    except TimeoutError:
        if proc.returncode is None:
            try:
                proc.kill()
            except ProcessLookupError:
                pass
            await proc.wait()
        raise SubprocessTimeoutError(f"ffprobe timed out after {timeout:.0f}s on {path}") from None
    except BaseException:
        if proc.returncode is None:
            try:
                proc.kill()
            except ProcessLookupError:
                pass
            await proc.wait()
        raise
    raw = out.decode().strip()
    if proc.returncode != 0 and not raw:
        raise SubprocessFailedError(f"ffprobe failed ({proc.returncode}) on {path}")
    try:
        return float(raw)
    except ValueError:
        return 0.0


def _rewrite_manifest_on_split(manifest_path: str, orig_name: str, parts: list[tuple[str, float]]):
    if not os.path.exists(manifest_path):
        return
    with open(manifest_path, encoding="utf-8") as f:
        content = f.read()

    lines = content.splitlines()
    new_lines = []
    for line in lines:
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

    with open(manifest_path, "w", encoding="utf-8") as f:
        f.write("\n".join(new_lines) + "\n")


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
    row_id: uuid.UUID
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
        """Public alias for cached file path on disk (`cache_dir/<key>`)."""
        return self._get_cache_path(key)

    def _get_cache_path(self, key: str) -> str:
        """Cache layout MIRRORS the storage key: ``cache_dir/<key>``."""
        return os.path.join(self.cache_dir, *self._safe_key_parts(key))

    @staticmethod
    def _safe_key_parts(key: str) -> list[str]:
        """Validate a storage key before it becomes a filesystem path."""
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
        filename = key.rsplit("/", 1)[-1]
        if size is None:
            size = await asyncio.to_thread(os.path.getsize, path)
        if sha is None:
            skip_sha = key.lower().endswith((".ts", ".m4s")) or is_safe_hls_init(filename)
            sha = None if skip_sha else await asyncio.to_thread(_calc_sha256_sync, path)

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

        try:
            send_kwargs: dict[str, str] = {}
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
                    uploaded_bot_id = res_dict.get("bot_id")
                    if uploaded_bot_id:
                        obj.bot_id = str(uploaded_bot_id)
                    obj.state = "uploaded"
                    session.add(obj)

            early_limit = max(
                0, int(getattr(self.settings, "telegram_early_cache_segments", 3))
            )
            early_segments = tuple(
                f"seg_{i:05d}.{ext}" for i in range(early_limit) for ext in ("ts", "m4s")
            )
            if (
                key.endswith((".webp", ".jpg", ".jpeg", ".png", ".m3u8"))
                or is_safe_hls_init(filename)
                or (early_segments and key.endswith(early_segments))
            ):
                partial_path = ""
                try:
                    cache_path = self._get_cache_path(key)
                    await asyncio.to_thread(
                        os.makedirs, os.path.dirname(cache_path), exist_ok=True
                    )
                    # Atomic write: Pingora serves /data/tg-cache directly without
                    # locking, so never expose a half-copied segment at cache_path.
                    partial_path = f"{cache_path}.{uuid.uuid4().hex}.partial"
                    await asyncio.to_thread(shutil.copyfile, path, partial_path)
                    await asyncio.to_thread(os.replace, partial_path, cache_path)
                    await asyncio.to_thread(cache_accounting.register, cache_path)
                except OSError as exc:
                    log.warning("telegram.cache_warm_copy_failed", key=key, error=str(exc))
                finally:
                    if partial_path and await asyncio.to_thread(os.path.exists, partial_path):
                        try:
                            await asyncio.to_thread(os.remove, partial_path)
                        except OSError:
                            pass

            # Optional Cloudflare R2 Hot-Tier mirror for first N early HLS segments
            # (`hot/<key>`, lifecycle-expired in 5d) — zero impact when R2 is unset.
            from packages.storage.r2_offload import (
                is_r2_configured,
                is_r2_early_segment_key,
                mirror_early_segment_to_r2,
            )

            r2_hot_limit = int(getattr(self.settings, "r2_offload_early_segments", 2) or 0)
            if (
                r2_hot_limit > 0
                and is_r2_early_segment_key(key, r2_hot_limit)
                and is_r2_configured(self.settings)
            ):
                try:
                    await mirror_early_segment_to_r2(self.settings, path, key)
                except Exception as exc:  # noqa: BLE001
                    log.debug("telegram.r2_early_mirror_skipped", key=key, error=str(exc))

            return UploadResult(key=key, size_bytes=size)
        except Exception as e:
            async with session_scope() as session:
                stmt = select(TelegramObject).where(TelegramObject.storage_key == key)
                res = await session.execute(stmt)
                obj = res.scalar_one_or_none()
                if obj:
                    obj.state = "failed"
                    obj.attempts += 1
                    obj.last_error = _mask_string(str(e))[:500]
                    session.add(obj)
            raise

    async def _mark_key_uploaded(self, key: str, size: int, sha_orig: str | None) -> None:
        async with session_scope() as session:
            stmt = select(TelegramObject).where(TelegramObject.storage_key == key)
            res = await session.execute(stmt)
            obj = res.scalar_one_or_none()
            if obj:
                obj.state = "uploaded"
                obj.size_bytes = size
                obj.sha256 = sha_orig
                session.add(obj)

    async def upload_file(
        self,
        path: str,
        key: str,
        content_type: str,
        chat_id: str | None = None,
        bot_token: str | None = None,
        **kwargs: Any,
    ) -> UploadResult:
        filename = key.rsplit("/", 1)[-1]
        size = await asyncio.to_thread(os.path.getsize, path)
        skip_sha = key.lower().endswith((".ts", ".m4s")) or is_safe_hls_init(filename)
        sha = None if skip_sha else await asyncio.to_thread(_calc_sha256_sync, path)

        if sha is not None and not (chat_id or bot_token):
            archive_chats = getattr(self.client, "_archive_chats", []) or []
            target_chat_id = (
                self.client.choose_chat_id(key)
                if len(archive_chats) > 1
                else getattr(self.client, "_chat_id", None)
            )
            async with session_scope() as session:
                dedup_filters = [
                    TelegramObject.sha256 == sha,
                    TelegramObject.size_bytes == size,
                    TelegramObject.state == "uploaded",
                    TelegramObject.file_id.isnot(None),
                ]
                if target_chat_id:
                    dedup_filters.append(TelegramObject.chat_id == target_chat_id)
                stmt = select(TelegramObject).where(*dedup_filters).limit(1)
                res = await session.execute(stmt)
                existing = res.scalar_one_or_none()
                if existing:
                    stmt2 = select(TelegramObject).where(TelegramObject.storage_key == key)
                    res2 = await session.execute(stmt2)
                    obj = res2.scalar_one_or_none()
                    if not obj:
                        obj = TelegramObject(storage_key=key)

                    obj.file_id = existing.file_id
                    obj.message_id = existing.message_id
                    obj.chat_id = existing.chat_id
                    obj.bot_id = existing.bot_id
                    obj.size_bytes = size
                    obj.sha256 = sha
                    obj.content_type = content_type
                    obj.state = "uploaded"
                    session.add(obj)

                    log.info("telegram.deduplicated", key=key, sha256=sha)
                    return UploadResult(key=key, size_bytes=size)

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
        split_timeout = float(getattr(self.settings, "ffmpeg_remux_timeout_seconds", 3600.0) or 3600.0)
        return await split_oversized_segment(
            path,
            key,
            content_type,
            sha_orig,
            max_object_bytes=self.MAX_OBJECT_BYTES,
            split_timeout=split_timeout,
            get_duration_fn=_get_duration,
            rewrite_manifest_fn=_rewrite_manifest_on_split,
            upload_single_fn=self._upload_single,
            mark_uploaded_fn=self._mark_key_uploaded,
            chat_id=chat_id,
            bot_token=bot_token,
        )

    async def _delete_remote_if_orphaned(self, session, obj) -> None:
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

    async def _remove_cache_entry(self, key: str) -> None:
        cache_path = self._get_cache_path(key)
        if await asyncio.to_thread(os.path.exists, cache_path):
            try:
                await asyncio.to_thread(os.remove, cache_path)
                await asyncio.to_thread(cache_accounting.unregister, cache_path)
            except Exception as exc:  # noqa: BLE001 - archive deletion remains best-effort
                log.warning(
                    "telegram.cache_delete_failed",
                    key=key,
                    error_type=type(exc).__name__,
                )

    async def _delete_object_rows(self, pending_objects: list[_PendingDelete]) -> None:
        if not pending_objects:
            return
        file_ids = {o.file_id for o in pending_objects if o.file_id}
        total_ref_counts: dict[str, int] = {}
        if file_ids:
            async with session_scope() as session:
                stmt_counts = (
                    select(TelegramObject.file_id, func.count(TelegramObject.id))
                    .where(
                        TelegramObject.file_id.in_(list(file_ids)),
                        TelegramObject.state != "deleted",
                    )
                    .group_by(TelegramObject.file_id)
                )
                total_ref_counts = dict((await session.execute(stmt_counts)).all())

        for item in pending_objects:
            await self._remove_cache_entry(item.storage_key)

        local_counts: dict[str, int] = {}
        for item in pending_objects:
            if item.file_id:
                local_counts[item.file_id] = local_counts.get(item.file_id, 0) + 1

        orphans_by_chat: dict[int | str, list[_PendingDelete]] = {}
        non_orphan_ids = []

        for item in pending_objects:
            if item.file_id:
                db_ref = total_ref_counts.get(item.file_id, 0)
                loc_ref = local_counts.get(item.file_id, 0)
                if db_ref - loc_ref == 0 and item.chat_id and item.message_id:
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
                        stmt_update = select(TelegramObject).where(
                            TelegramObject.id.in_(success_row_ids)
                        )
                        res_update = await session.execute(stmt_update)
                        for o in res_update.scalars().all():
                            o.state = "deleted"
                            session.add(o)

                if failed_items_with_err:
                    async with session_scope() as session:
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

    async def delete_exact_keys(self, keys: list[str]) -> None:
        """Delete ONLY the exact specified storage keys (never wildcard `{prefix}/%`).

        Used by reference-safe GC when multiple per-user clips share a session prefix.
        """
        clean_keys = list(dict.fromkeys(k for k in keys if k))
        if not clean_keys:
            return
        for k in clean_keys:
            await self._remove_cache_entry(k)

        pending_objects: list[_PendingDelete] = []
        async with session_scope() as session:
            for start in range(0, len(clean_keys), 400):
                batch = clean_keys[start : start + 400]
                objs = (
                    await session.execute(
                        select(TelegramObject).where(
                            TelegramObject.storage_key.in_(batch),
                            TelegramObject.state != "deleted",
                        )
                    )
                ).scalars().all()
                pending_objects.extend(
                    _PendingDelete(
                        row_id=o.id,
                        storage_key=o.storage_key,
                        file_id=o.file_id,
                        chat_id=o.chat_id,
                        message_id=o.message_id,
                    )
                    for o in objs
                )
        await self._delete_object_rows(pending_objects)

    async def delete(self, *keys: str) -> None:
        for key in keys:
            if not key:
                continue

            await self._remove_cache_entry(key)

            if key.endswith(".m3u8"):
                prefix = self.prefix_of(key)
                async with session_scope() as session:
                    stmt = select(TelegramObject).where(
                        storage_key_prefix_filter(TelegramObject.storage_key, f"{prefix}/"),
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
                await self._delete_object_rows(pending_objects)
            else:
                obj_id: uuid.UUID | None = None
                remote_target: tuple[str, int] | None = None
                async with session_scope() as session:
                    stmt = select(TelegramObject).where(
                        TelegramObject.storage_key == key,
                        TelegramObject.state != "deleted",
                    )
                    res = await session.execute(stmt)
                    obj = res.scalar_one_or_none()
                    if obj:
                        obj_id = obj.id
                        if obj.file_id and obj.message_id and obj.chat_id:
                            others = (
                                await session.execute(
                                    select(func.count(TelegramObject.id)).where(
                                        TelegramObject.file_id == obj.file_id,
                                        TelegramObject.id != obj.id,
                                        TelegramObject.state != "deleted",
                                    )
                                )
                            ).scalar() or 0
                            if others == 0:
                                remote_target = (obj.chat_id, obj.message_id)

                if obj_id is not None:
                    # Perform network I/O outside SQLite transaction scope.
                    if remote_target is not None:
                        await self.client.delete_message(remote_target[0], remote_target[1])
                    async with session_scope() as session:
                        obj_row = await session.get(TelegramObject, obj_id)
                        if obj_row and obj_row.state != "deleted":
                            obj_row.state = "deleted"
                            session.add(obj_row)
