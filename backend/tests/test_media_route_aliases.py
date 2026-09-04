import pytest
from fastapi.testclient import TestClient

from apps.api.main import app
from packages.core.settings import get_settings


@pytest.fixture
def client():
    return TestClient(app)


def test_media_route_aliases_exist(client):
    resp_v1 = client.get('/api/v1/media/test/file.ts')
    assert resp_v1.status_code == 403

    resp_api = client.get('/api/media/test/file.ts')
    assert resp_api.status_code == 403

    resp_raw = client.get('/media/test/file.ts')
    assert resp_raw.status_code == 403


@pytest.mark.asyncio
async def test_media_route_with_node_auth(client, monkeypatch):
    monkeypatch.setenv('EDGE_NODE_AUTH_SECRET', 'test-secret-12345')
    get_settings.cache_clear()

    resp = client.get(
        '/api/v1/media/test/file.ts',
        headers={'x-node-auth': 'test-secret-12345'},
    )
    assert resp.status_code in (404, 400)
