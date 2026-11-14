"""The WorkDash plans preview cannot escape its host-side root."""
import pytest
from fastapi import HTTPException
from hermes_cli.web_routers.files import _personaldash_plan_bytes


@pytest.fixture
def plans(tmp_path, monkeypatch):
    home = tmp_path / "home"
    root = home / ".hermes" / "plans"
    root.mkdir(parents=True)
    monkeypatch.setenv("HERMES_HOME", str(home))
    monkeypatch.delenv("HERMES_DASHBOARD_FILES_ROOT", raising=False)
    return root


def test_reads_exact_markdown_bytes(plans):
    path = plans / "plan.md"
    path.write_bytes("# 中文\n".encode())
    assert _personaldash_plan_bytes(str(path)) == path.read_bytes()


@pytest.mark.parametrize("relative", ["../secret.md", ".hidden.md", "Secrets/x.md", "file.json", "", "a//b.md"])
def test_rejects_unapproved_paths(plans, relative):
    with pytest.raises(HTTPException) as error:
        _personaldash_plan_bytes(str(plans) + "/" + relative)
    assert error.value.status_code == 403


@pytest.mark.parametrize("directory", [False, True])
def test_rejects_symlinks(plans, directory):
    outside = plans.parent.parent / "outside"
    outside.mkdir()
    (outside / "secret.md").write_text("secret")
    if directory:
        (plans / "link").symlink_to(outside, target_is_directory=True)
        target = plans / "link" / "secret.md"
    else:
        target = plans / "link.md"
        target.symlink_to(outside / "secret.md")
    with pytest.raises(HTTPException) as error:
        _personaldash_plan_bytes(str(target))
    assert error.value.status_code == 403


def test_rejects_symlinked_root_ancestor(plans, tmp_path):
    plans.rmdir()
    plans.parent.rmdir()
    outside = tmp_path / "outside"
    (outside / "plans").mkdir(parents=True)
    (outside / "plans" / "secret.md").write_text("secret")
    plans.parent.symlink_to(outside, target_is_directory=True)
    with pytest.raises(HTTPException) as error:
        _personaldash_plan_bytes(str(plans / "secret.md"))
    assert error.value.status_code == 403


def test_missing_and_large_files(plans):
    with pytest.raises(HTTPException) as error:
        _personaldash_plan_bytes(str(plans / "missing.md"))
    assert error.value.status_code == 404
    large = plans / "large.md"
    with large.open("wb") as stream:
        stream.truncate(8 * 1024 * 1024 + 1)
    with pytest.raises(HTTPException) as error:
        _personaldash_plan_bytes(str(large))
    assert error.value.status_code == 413


def test_route_requires_authentication_and_returns_no_store(plans, monkeypatch):
    import base64
    from fastapi.testclient import TestClient
    from hermes_cli import web_server

    monkeypatch.setattr(web_server.app.state, "ui_surface", "dashboard", raising=False)
    monkeypatch.setattr(web_server.app.state, "auth_required", False, raising=False)
    monkeypatch.setattr(web_server.app.state, "bound_host", "127.0.0.1", raising=False)
    monkeypatch.setattr(web_server, "_SESSION_TOKEN", "test-session-token")
    monkeypatch.setenv("HERMES_DASHBOARD_NATIVE_BROWSER", "1")
    plan = plans / "hello.md"
    plan.write_bytes(b"# marker\n")
    client = TestClient(web_server.app, base_url="http://127.0.0.1")
    url = "/api/workdash/plan-file"
    assert client.get(url, params={"path": str(plan)}).status_code == 401
    response = client.get(url, params={"path": str(plan)}, headers={
        "X-Hermes-Session-Token": web_server._SESSION_TOKEN,
    })
    assert response.status_code == 200, response.text
    assert base64.b64decode(response.json()["data_base64"]) == b"# marker\n"
    assert response.headers["cache-control"] == "no-store"
