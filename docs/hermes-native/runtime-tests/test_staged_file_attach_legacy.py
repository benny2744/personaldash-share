"""Browser upload receipts must work on the standalone dashboard's legacy RPC."""
import io
from pathlib import Path
import threading

import pytest
from tui_gateway import server


@pytest.fixture
def staged(tmp_path, monkeypatch):
    from hermes_cli import install_identity
    from hermes_cli.staged_uploads import publish_staged_upload, staged_upload_descriptor

    home = tmp_path / "home"
    home.mkdir()
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    monkeypatch.setenv("HERMES_HOME", str(home))
    monkeypatch.setattr(install_identity, "_INSTALL_ID_CACHE", {"root": None, "value": None})
    monkeypatch.setattr(server, "_sessions", {"sid": {
        "profile_home": str(home), "cwd": str(workspace), "attached_images": [],
        "running": False, "history_lock": threading.Lock(),
    }})
    path = publish_staged_upload(io.BytesIO(b"browser attachment marker"), home, "notes.txt")
    receipt = staged_upload_descriptor(path, home)
    assert receipt is not None
    return home, path, receipt


def attach(receipt, **extra):
    return server._methods["file.attach"](1, {
        "session_id": "sid", "name": "notes.txt", "staged_upload": receipt, **extra,
    })


def test_receipt_copies_bytes_and_returns_ref(staged):
    home, source, receipt = staged
    reply = attach(receipt)
    assert "error" not in reply, reply
    result = reply["result"]
    stored = Path(result["path"])
    assert stored.parent == home / "attachments"
    assert stored.read_bytes() == source.read_bytes() == b"browser attachment marker"
    assert result["uploaded"] and result["ref_text"].startswith("@file:")


@pytest.mark.parametrize("case", ["foreign", "other-profile", "outside", "missing", "malformed"])
def test_invalid_receipt_never_falls_back(staged, tmp_path, case):
    home, source, receipt = staged
    receipt = dict(receipt)
    if case == "foreign":
        receipt["install_id"] = "another-install"
    elif case == "other-profile":
        receipt["profile_home"] = str(tmp_path / "other")
    elif case == "outside":
        outside = home / "secret.txt"
        outside.write_text("secret")
        receipt["path"] = str(outside)
    elif case == "missing":
        source.unlink()
    else:
        receipt = "not a receipt"
    reply = attach(receipt, path=str(source), data_url="data:text/plain;base64,d3Jvbmc=")
    assert "error" in reply, reply
    assert not (home / "attachments").exists()


def test_oversized_receipt_is_refused(staged):
    from hermes_constants import WEBAPP_ATTACHMENT_MAX_BYTES
    home, source, receipt = staged
    with source.open("r+b") as stream:
        stream.truncate(WEBAPP_ATTACHMENT_MAX_BYTES + 1)
    reply = attach(receipt)
    assert "error" in reply
    assert not (home / "attachments").exists()
