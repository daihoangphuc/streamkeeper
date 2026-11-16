from fastapi.testclient import TestClient

from apps.api.main import app


def test_configured_public_hostname_is_allowed():
    response = TestClient(app).get("/docs", headers={"host": "streamkeeper.phucndh.tech"})
    assert response.status_code == 200


def test_unknown_hostname_is_rejected():
    response = TestClient(app).get("/docs", headers={"host": "attacker.invalid"})
    assert response.status_code == 400
