"""Tests for Captcha Solver provider interfaces."""
from packages.core.captcha_solver import (
    CapSolverProvider,
    CustomWebhookSolver,
    TwoCaptchaProvider,
)


def test_capsolver_initialization():
    solver = CapSolverProvider(api_key="test-api-key")
    assert solver.api_key == "test-api-key"
    assert solver.API_BASE == "https://api.capsolver.com"


def test_2captcha_initialization():
    solver = TwoCaptchaProvider(api_key="test-2captcha-key")
    assert solver.api_key == "test-2captcha-key"
    assert solver.API_BASE == "https://2captcha.com"


def test_custom_webhook_solver():
    solver = CustomWebhookSolver(webhook_url="https://my-solver.example.com/solve", secret="sec123")
    assert solver.webhook_url == "https://my-solver.example.com/solve"
    assert solver.secret == "sec123"
