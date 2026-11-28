"""Telegram userbot and channel management helpers."""
from __future__ import annotations

import os

from packages.core.logging import get_logger
from packages.core.settings import get_settings
from packages.storage.telegram_client import TelegramClient

log = get_logger(__name__)


async def _fetch_bot_info(client: TelegramClient, bot_token: str | None = None) -> dict:
    me = await client.get_me(bot_token)
    return {
        "id": me.get("id"),
        "username": me.get("username", ""),
        "first_name": me.get("first_name", ""),
    }


async def _fetch_all_bot_usernames(
    client: TelegramClient, settings, *, primary_username: str = ""
) -> list[str]:
    tokens = getattr(settings, "bot_tokens_pool", None) or (
        [settings.telegram_bot_token] if getattr(settings, "telegram_bot_token", None) else []
    )
    usernames: list[str] = [primary_username] if primary_username else []
    default_tok = (getattr(settings, "telegram_bot_token", "") or "").strip()
    for t in tokens:
        t = t.strip()
        if not t:
            continue
        if primary_username and t == default_tok:
            continue
        try:
            info = await client.get_me(t)
            uname = info.get("username", "")
            if uname and uname not in usernames:
                usernames.append(uname)
        except Exception as exc:
            log.warning("get_all_bot_usernames.failed", error=str(exc))
    return usernames


async def verify_channel_access(chat_id: str, bot_token: str | None = None) -> dict:
    """Verifies that the bot can post into the specified Telegram channel/chat."""
    settings = get_settings()
    client = TelegramClient(settings)
    try:
        chat = await client.get_chat(chat_id, bot_token=bot_token)
        test_msg = await client.send_message(
            chat_id=chat_id,
            text="StreamKeeper: Kết nối kênh lưu trữ thành công! (Storage Connected)",
            bot_token=bot_token,
        )
        msg_id = test_msg.get("message_id")
        if msg_id:
            try:
                await client.delete_message(chat_id, msg_id, bot_token=bot_token)
            except Exception:
                pass

        return {
            "ok": True,
            "chat_id": str(chat.get("id")),
            "title": chat.get("title") or chat.get("username") or "Private Storage Channel",
            "type": chat.get("type", "channel"),
        }
    except Exception as exc:
        log.warning("verify_channel_access.failed", chat_id=chat_id, error=str(exc))
        return {
            "ok": False,
            "error": str(exc),
        }
    finally:
        await client.close()


async def auto_create_channel_for_user(user_identifier: str) -> dict:
    """Attempts to auto-create a channel via userbot session or generates deep-link setup instructions."""
    settings = get_settings()
    session_str = (
        getattr(settings, "telegram_userbot_session", "")
        or os.getenv("TELEGRAM_USERBOT_SESSION", "")
    ).strip()

    tg_client = TelegramClient(settings)
    try:
        bot_info = {}
        try:
            bot_info = await _fetch_bot_info(tg_client)
        except Exception as exc:
            log.warning("auto_create_channel.get_bot_info_failed", error=str(exc))

        bot_username = bot_info.get("username", "")

        if session_str:
            try:
                from telethon import TelegramClient as TelethonClient
                from telethon.sessions import StringSession
                from telethon.tl.functions.channels import CreateChannelRequest, EditAdminRequest
                from telethon.tl.types import ChatAdminRights

                raw_api_id = (
                    getattr(settings, "telegram_api_id", "")
                    or os.getenv("TELEGRAM_API_ID", "")
                )
                api_id = int(raw_api_id) if raw_api_id else 0
                api_hash = (
                    getattr(settings, "telegram_api_hash", "")
                    or os.getenv("TELEGRAM_API_HASH", "")
                )

                if api_id and api_hash:
                    async with TelethonClient(StringSession(session_str), api_id, api_hash) as client:
                        title = f"StreamKeeper - {user_identifier}"
                        channel = None
                        try:
                            async for dialog in client.iter_dialogs(limit=100):
                                if dialog.is_channel and getattr(dialog, "title", None) == title:
                                    channel = dialog.entity
                                    log.info("userbot.channel_reused", title=title, chat_id=dialog.id)
                                    break
                        except Exception as find_exc:
                            log.warning("userbot.find_existing_channel_failed", error=str(find_exc))

                        if channel is None:
                            created = await client(
                                CreateChannelRequest(
                                    title=title,
                                    about="Kênh lưu trữ video tự động StreamKeeper",
                                    megagroup=False,
                                )
                            )
                            channel = created.chats[0]

                        raw_id = str(channel.id).replace("-100", "").replace("-", "")
                        chat_id = f"-100{raw_id}"

                        try:
                            target_bots = await _fetch_all_bot_usernames(
                                tg_client, settings, primary_username=bot_username
                            )
                            if not target_bots and bot_username:
                                target_bots = [bot_username]

                            rights = ChatAdminRights(
                                post_messages=True,
                                edit_messages=True,
                                delete_messages=True,
                                invite_users=True,
                            )

                            for b_uname in target_bots:
                                clean_uname = b_uname.lstrip("@")
                                try:
                                    await client(
                                        EditAdminRequest(
                                            channel=channel,
                                            user_id=clean_uname,
                                            admin_rights=rights,
                                            rank="StorageBot",
                                        )
                                    )
                                except Exception as p_exc:
                                    log.warning("userbot.promote_admin_failed", bot=clean_uname, error=str(p_exc))
                        except Exception as prom_exc:
                            log.warning("userbot.promote_pipeline_failed", error=str(prom_exc))

                        return {
                            "mode": "auto_created",
                            "status": "ok",
                            "chat_id": chat_id,
                            "title": title,
                            "message": f"Đã tự động tạo kênh {title} và thêm bot quản trị viên!",
                        }
            except ImportError:
                log.info("telethon not installed, falling back to deeplink instructions")
            except Exception as exc:
                log.warning("userbot.auto_create_failed", error=str(exc))

        deeplink = (
            f"https://t.me/{bot_username}?startchannel&admin=post_messages+edit_messages+delete_messages"
            if bot_username
            else ""
        )

        return {
            "mode": "manual_link",
            "status": "ready",
            "bot_username": bot_username,
            "deeplink": deeplink,
            "instructions": (
                "Nhấn vào liên kết để thêm Bot vào Kênh lưu trữ Telegram của bạn (hoặc tạo Kênh mới và thêm Bot làm Admin). "
                "Sau đó sao chép Channel ID (dạng -100...) và lưu vào mục Cài đặt."
            ),
        }
    finally:
        await tg_client.close()
