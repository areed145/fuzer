"""Who may show Fuzer in a frame."""

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from fuzer.api.security import RequestBounds
from fuzer.core.access import AccessError


def headers(monkeypatch, value):
    monkeypatch.setenv("FUZER_FRAMED_BY", value)
    app = FastAPI()
    app.add_middleware(RequestBounds)
    return TestClient(app).get("/").headers


def test_only_fuzer_frames_itself_by_default(monkeypatch):
    got = headers(monkeypatch, "")
    assert got["x-frame-options"] == "SAMEORIGIN" and "content-security-policy" not in got


def test_one_named_site_may(monkeypatch):
    got = headers(monkeypatch, "https://conn.example.net/")
    assert got["content-security-policy"] == "frame-ancestors 'self' https://conn.example.net"
    assert "x-frame-options" not in got  # it can't name another site, and would refuse this one


@pytest.mark.parametrize("value", ["*", "conn.example.net", "https://a.example https://b.example", "https://a.example/x", "https://*.example"])
def test_it_is_one_origin(monkeypatch, value):
    with pytest.raises(AccessError):
        headers(monkeypatch, value)
