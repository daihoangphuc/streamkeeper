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


class CaptchaSolveError(Exception):
    """Raised when captcha solving fails or times out."""


class BaseCaptchaSolver(abc.ABC):
    @abc.abstractmethod
    async def solve_tiktok_challenge(
        self,
        challenge_code: str,
        page_url: str,
        verify_params: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Solves a TikTok verification challenge and returns tokens/cookies."""
        raise NotImplementedError

    @abc.abstractmethod
    async def get_balance(self) -> float:
        """Returns the current account balance (in USD)."""
        raise NotImplementedError


class CapSolverProvider(BaseCaptchaSolver):
    """CapSolver.com API integration for TikTok and Web challenges."""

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

    async def solve_tiktok_challenge(
        self,
        challenge_code: str,
        page_url: str,
        verify_params: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        if not self.api_key:
            raise CaptchaSolveError("CapSolver API key not configured")

        task_payload: dict[str, Any] = {
            "clientKey": self.api_key,
            "task": {
                "type": "AntiTikTokTask",
                "websiteURL": page_url,
                "challengeCode": challenge_code,
                "params": verify_params or {},
            },
        }

        async with httpx.AsyncClient(timeout=30.0) as client:
            res = await client.post(f"{self.API_BASE}/createTask", json=task_payload)
            data = res.json()
            if data.get("errorId", 0) != 0:
                raise CaptchaSolveError(f"CapSolver createTask error: {data.get('errorDescription')}")

            task_id = data.get("taskId")
            if not task_id:
                raise CaptchaSolveError("No taskId returned from CapSolver")

            # Poll for result
            for _ in range(30):
                await asyncio.sleep(2.0)
                res = await client.post(
                    f"{self.API_BASE}/getTaskResult",
                    json={"clientKey": self.api_key, "taskId": task_id},
                )
                res_data = res.json()
                status = res_data.get("status")
                if status == "ready":
                    return res_data.get("solution", {})
                elif status == "failed":
                    raise CaptchaSolveError(f"CapSolver task failed: {res_data.get('errorDescription')}")

            raise CaptchaSolveError("CapSolver solve timed out after 60 seconds")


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

    async def solve_tiktok_challenge(
        self,
        challenge_code: str,
        page_url: str,
        verify_params: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        if not self.api_key:
            raise CaptchaSolveError("2Captcha API key not configured")

        payload = {
            "key": self.api_key,
            "method": "tiktok",
            "pageurl": page_url,
            "json": 1,
            **(verify_params or {}),
        }

        async with httpx.AsyncClient(timeout=30.0) as client:
            res = await client.post(f"{self.API_BASE}/in.php", data=payload)
            data = res.json()
            if data.get("status") != 1:
                raise CaptchaSolveError(f"2Captcha in.php error: {data.get('request')}")

            req_id = data.get("request")
            for _ in range(30):
                await asyncio.sleep(3.0)
                res = await client.get(
                    f"{self.API_BASE}/res.php",
                    params={"key": self.api_key, "action": "get", "id": req_id, "json": 1},
                )
                res_data = res.json()
                if res_data.get("status") == 1:
                    return {"token": res_data.get("request")}
                if res_data.get("request") != "CAPCHA_NOT_READY":
                    raise CaptchaSolveError(f"2Captcha error: {res_data.get('request')}")

            raise CaptchaSolveError("2Captcha solve timed out after 90 seconds")


class CustomWebhookSolver(BaseCaptchaSolver):
    """Custom microservice / Webhook solver integration."""

    def __init__(self, webhook_url: str, secret: str = "") -> None:
        self.webhook_url = webhook_url
        self.secret = secret

    async def get_balance(self) -> float:
        return 999.0

    async def solve_tiktok_challenge(
        self,
        challenge_code: str,
        page_url: str,
        verify_params: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        if not self.webhook_url:
            raise CaptchaSolveError("Custom solver webhook URL not configured")

        headers = {}
        if self.secret:
            headers["Authorization"] = f"Bearer {self.secret}"

        payload = {
            "challenge_code": challenge_code,
            "page_url": page_url,
            "params": verify_params or {},
        }

        async with httpx.AsyncClient(timeout=45.0) as client:
            res = await client.post(self.webhook_url, json=payload, headers=headers)
            if res.status_code != 200:
                raise CaptchaSolveError(f"Custom solver HTTP error: {res.status_code}")
            return res.json()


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
