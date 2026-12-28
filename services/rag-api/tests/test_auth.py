"""Bearer auth is mandatory and constant-time; /health stays open."""

import pytest
from app import config
from app.main import verify_token
from fastapi import HTTPException


def test_missing_header_401():
    with pytest.raises(HTTPException) as e:
        verify_token(None)
    assert e.value.status_code == 401


def test_wrong_token_403():
    with pytest.raises(HTTPException) as e:
        verify_token("Bearer nope")
    assert e.value.status_code == 403


def test_wrong_scheme_403():
    with pytest.raises(HTTPException) as e:
        verify_token("Basic " + config.API_TOKEN)
    assert e.value.status_code == 403


def test_right_token_passes():
    assert verify_token("Bearer " + config.API_TOKEN) is None


def test_empty_token_refuses_to_start(monkeypatch):
    monkeypatch.setattr(config, "API_TOKEN", "")
    monkeypatch.setattr(config, "ALLOW_NO_AUTH", False)
    with pytest.raises(RuntimeError):
        config.validate_auth_config()
