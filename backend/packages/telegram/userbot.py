"""Telegram userbot and channel management helpers."""
from __future__ import annotations

from packages.core.logging import get_logger
from packages.core.settings import get_settings
from packages.storage.telegram_client import TelegramClient

log = get_logger(__name__)


async def get_bot_info(bot_token: str | None = None) -> dict:
    """Retrieves basic bot info (username, id, name)."""
    settings = get_settings()
    client = TelegramClient(settings)
    try:
        me = await client.get_me(bot_token)
        return {
            "id": me.get("id"),
            "username": me.get("username", ""),
            "first_name": me.get("first_name", ""),
        }
    finally:
        await client.close()


async def verify_channel_access(chat_id: str, bot_token: str | None = None) -> dict:
    """Verifies that the bot can post into the specified Telegram channel/chat."""
    settings = get_settings()
    client = TelegramClient(settings)
    try:
        chat = await client.get_chat(chat_id, bot_token=bot_token)
        # Try sending a test message to ensure post permissions
        test_msg = await client.send_message(
            chat_id=chat_id,
            text="StreamKeeper: Ket noi kenh luu tru thanh cong! (Storage Connected)",
            bot_token=bot_token,
        )
        msg_id = test_msg.get("message_id")
        # Try deleting the test message to keep channel clean
        if msg_id:
            try:
                await client.delete_message(chat_id, msg_id)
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
    session_str = getattr(settings, "telegram_userbot_session", "").strip()

    # Fetch default bot username for deeplink
    bot_info = {}
    try:
        bot_info = await get_bot_info()
    except Exception as exc:
        log.warning("auto_create_channel.get_bot_info_failed", error=str(exc))

    bot_username = bot_info.get("username", "")

    if session_str:
        try:
            from telethon import TelegramClient as TelethonClient
            from telethon.sessions import StringSession
            from telethon.tl.functions.channels import CreateChannelRequest, EditAdminRequest
            from telethon.tl.types import ChatAdminRights

            api_id = int(settings.telegram_api_id) if settings.telegram_api_id else 0
            api_hash = settings.telegram_api_hash

            if api_id and api_hash:
                async with TelethonClient(StringSession(session_str), api_id, api_hash) as client:
                    title = f"StreamKeeper - {user_identifier}"
                    created = await client(
                        CreateChannelRequest(
                            title=title,
                            about="Kenh luu tru video tu dong StreamKeeper",
                            megagroup=False,
                        )
                    )
                    channel = created.chats[0]
                    chat_id = f"-100{channel.id}"

                    # Promote system bot to admin if username is known
                    if bot_username:
                        rights = ChatAdminRights(
                            post_messages=True,
                            edit_messages=True,
                            delete_messages=True,
                            invite_users=True,
                        )
                        await client(
                            EditAdminRequest(
                                channel=channel,
                                user_id=bot_username,
                                admin_rights=rights,
                                rank="StorageBot",
                            )
                        )

                    return {
                        "mode": "auto_created",
                        "status": "ok",
                        "chat_id": chat_id,
                        "title": title,
                        "message": f"Da tu dong tao kenh {title} va them bot @{bot_username} lam quan tri vien!",
                    }
        except ImportError:
            log.info("telethon not installed, falling back to deeplink instructions")
        except Exception as exc:
            log.warning("userbot.auto_create_failed", error=str(exc))

    # Fallback to 1-Click Bot Deeplink Setup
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
            "Nhan vao lien ket de them Bot vao Kenh luu tru Telegram cua ban (hoac tao Kenh moi va them Bot lam Admin). "
            "Sau do sao chep Channel ID (dang -100...) va luu vao muc Cai dat."
        ),
    }