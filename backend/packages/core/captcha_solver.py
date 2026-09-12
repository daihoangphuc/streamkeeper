"""Captcha Solver Engine for TikTok & multi-platform live scrapers.

Provides unified interface for solving challenges (Slide Captcha, 3D Puzzle,
Cloudflare Turnstile) via CapSolver, 2Captcha, or Custom Webhook services.
"""
from __future__ import annotations

import abc
import asyncio
from typing import Any

import httpx

from packages.core.logging import get_logger
from packages.core.settings import get_settings

log = get_logger("core.captcha_solver")


class BaseCaptchaSolver(abc.ABC):
    @abc.abstractmethod
    async def get_balance(self) -> float:
        """Returns the current account balance (in USD)."""
        raise NotImplementedError


class CapSolverProvider(BaseCaptchaSolver):
    """CapSolver.com API integration for Web challenges."""

    API_BASE = "https://api.capsolver.com"

    def __init__(self, api_key: str) -> None:
        self.api_key = api_key

    async def get_balance(self) -> float:
        if not self.api_key:
            return 0.0
        try:
            async with httpx.AsyncClient(timeout=10.0) as client:
                res = await client.post(
                    f"{self.API_BASE}/getBalance",
                    json={"clientKey": self.api_key},
                )
                data = res.json()
                if data.get("errorId", 0) == 0:
                    return float(data.get("balance", 0.0))
                return 0.0
        except Exception as exc:
            log.warning("capsolver_get_balance_failed", error=str(exc))
            return 0.0


class TwoCaptchaProvider(BaseCaptchaSolver):
    """2Captcha.com integration."""

    API_BASE = "https://2captcha.com"

    def __init__(self, api_key: str) -> None:
        self.api_key = api_key

    async def get_balance(self) -> float:
        if not self.api_key:
            return 0.0
        try:
            async with httpx.AsyncClient(timeout=10.0) as client:
                res = await client.get(
                    f"{self.API_BASE}/res.php",
                    params={"key": self.api_key, "action": "getbalance", "json": 1},
                )
                data = res.json()
                if data.get("status") == 1:
                    return float(data.get("request", 0.0))
                return 0.0
        except Exception as exc:
            log.warning("2captcha_get_balance_failed", error=str(exc))
            return 0.0


class CustomWebhookSolver(BaseCaptchaSolver):
    """Custom microservice / Webhook solver integration."""

    def __init__(self, webhook_url: str, secret: str = "") -> None:
        self.webhook_url = webhook_url
        self.secret = secret

    async def get_balance(self) -> float:
        return 999.0


def get_captcha_solver() -> BaseCaptchaSolver | None:
    settings = get_settings()
    provider = getattr(settings, "captcha_solver_provider", "none") or "none"
    provider = provider.strip().lower()
    api_key = getattr(settings, "captcha_solver_api_key", "") or ""

    if provider == "capsolver" and api_key:
        return CapSolverProvider(api_key)
    elif provider in ("2captcha", "twocaptcha") and api_key:
        return TwoCaptchaProvider(api_key)
    elif provider == "custom":
        webhook_url = getattr(settings, "captcha_solver_webhook_url", "") or ""
        if webhook_url:
            return CustomWebhookSolver(webhook_url, secret=api_key)
    return None
