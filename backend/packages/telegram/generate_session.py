"""CLI utility to generate a Telegram Userbot StringSession."""
from __future__ import annotations

import os
import sys

from packages.core.settings import get_settings


def main() -> None:
    try:
        from telethon.sync import TelegramClient
        from telethon.sessions import StringSession
    except ImportError:
        print("[ERROR] Thu vien 'telethon' chua duoc cai dat. Hay chay: pip install telethon")
        sys.exit(1)

    print("=" * 60)
    print(" STREAMKEEPER - TAO PHIEN DANG NHAP TELEGRAM USERBOT (MTProto)")
    print("=" * 60)

    settings = get_settings()
    api_id_val = settings.telegram_api_id or os.getenv("TELEGRAM_API_ID", "")
    api_hash_val = settings.telegram_api_hash or os.getenv("TELEGRAM_API_HASH", "")

    if not api_id_val:
        api_id_val = input("Nhap TELEGRAM_API_ID (lay tu my.telegram.org): ").strip()
    else:
        print(f"-> Su dung TELEGRAM_API_ID: {api_id_val}")

    if not api_hash_val:
        api_hash_val = input("Nhap TELEGRAM_API_HASH (lay tu my.telegram.org): ").strip()
    else:
        masked = api_hash_val[:6] + "***" if len(api_hash_val) > 6 else "***"
        print(f"-> Su dung TELEGRAM_API_HASH: {masked}")

    try:
        api_id = int(api_id_val)
    except ValueError:
        print("[ERROR] TELEGRAM_API_ID phai la mot so nguyen!")
        sys.exit(1)

    print("\n[INFO] Dang ket noi toi Telegram...")
    print("[INFO] Telegram se hoi So dien thoai (+84...) va Ma OTP gui ve app Telegram.")

    with TelegramClient(StringSession(), api_id, api_hash_val) as client:
        session_str = client.session.save()
        me = client.get_me()
        print("\n" + "=" * 60)
        print(f" [SUCCESS] DANG NHAP THANH CONG! Tai khoan: {me.first_name} (@{me.username or me.phone})")
        print("=" * 60)
        print("\nChuoi TELEGRAM_USERBOT_SESSION cua ban la:\n")
        print(session_str)
        print("\n" + "-" * 60)
        print("Hay copy chuoi tren va dan vao file .env tren VPS:")
        print(f'TELEGRAM_USERBOT_SESSION="{session_str}"')
        print("-" * 60)


if __name__ == "__main__":
    main()