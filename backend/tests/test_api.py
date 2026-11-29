from uuid import uuid4
import base64
from datetime import datetime, timedelta, timezone
import json

import httpx
import pytest
from fastapi.testclient import TestClient

from clipforge.api import app, repository
from clipforge.integrations.repository import Repository
from clipforge.core.settings import Settings


OWNER = str(uuid4())
PROJECT = str(uuid4())
JOB = str(uuid4())


def settings(**kwargs):
    return Settings(
        _env_file=None, supabase_url="https://supabase.test",
        supabase_publishable_key="public-test-key", supabase_secret_key="private-test-key",
        groq_key="groq-test-key", gemini_api_key="gemini-test-key", **kwargs,
    )


def project_row():
    return {
        "id": PROJECT, "owner_id": OWNER, "name": "Test", "source_filename": "source.mp4",
        "source_key": f"{OWNER}/{PROJECT}/source.mp4", "status": "ready",
        "duration_ms": 1000, "latest_version_id": None,
        "transcript": {"segments": [], "words": []},
    }


@pytest.fixture
def client_factory():
    clients = []

    def factory(handler):
        repo = Repository(settings(), httpx.Client(transport=httpx.MockTransport(handler)))
        app.dependency_overrides[repository] = lambda: repo
        client = TestClient(app, raise_server_exceptions=False)
        clients.append((client, repo))
        return client

    yield factory
    app.dependency_overrides.clear()
    for client, repo in clients:
        client.close()
        repo.close()


def authenticated_response(request):
    if request.url.path == "/auth/v1/user":
        assert request.headers["apikey"] == "public-test-key"
        assert request.headers["authorization"] == "Bearer session"
        return httpx.Response(200, json={"id": OWNER})
    assert request.headers["apikey"] == "private-test-key"
    assert "authorization" not in request.headers
    if request.url.path.endswith("/rpc/clipforge_deletion_v2_schema"):
        return httpx.Response(200, json=True)
    return None


def test_every_product_route_requires_session(client_factory):
    client = client_factory(lambda _: pytest.fail("No upstream call without bearer"))
    paths = [
        ("get", "/projects", None), ("post", "/projects", {"name": "x", "filename": "x.mp4"}),
        ("get", f"/projects/{PROJECT}", None),
        ("delete", f"/projects/{PROJECT}", None),
        ("get", f"/projects/{PROJECT}/deletion", None),
        ("post", f"/projects/{PROJECT}/upload-access", None),
        ("post", f"/projects/{PROJECT}/upload-complete", None),
        ("get", f"/projects/{PROJECT}/source-access", None),
        ("post", f"/projects/{PROJECT}/suggestions", None),
        ("get", f"/projects/{PROJECT}/versions", None),
        ("get", f"/projects/{PROJECT}/jobs", None),
        ("post", f"/projects/{PROJECT}/versions", {
            "base_version_id": None, "expected_latest_version_id": None, "removals": [],
        }),
        ("post", f"/projects/{PROJECT}/exports", {"version_id": str(uuid4())}),
        ("get", f"/jobs/{JOB}", None),
        ("get", f"/jobs/{JOB}/download-access", None),
    ]
    for method, path, body in paths:
        response = client.request(method, path, json=body, headers={"Idempotency-Key": "key"})
        assert response.status_code == 401
        assert response.json()["detail"]["code"] == "unauthorized"


def test_cross_owner_project_is_not_found(client_factory):
    def handler(request):
        auth = authenticated_response(request)
        if auth:
            return auth
        assert request.url.params["owner_id"] == f"eq.{OWNER}"
        return httpx.Response(200, json=[])

    client = client_factory(handler)
    response = client.get(f"/projects/{PROJECT}", headers={"Authorization": "Bearer session"})
    assert response.status_code == 404
    assert response.json() == {"detail": {"code": "not_found", "message": "Project was not found."}}


def test_job_read_rechecks_project_owner(client_factory):
    def handler(request):
        auth = authenticated_response(request)
        if auth:
            return auth
        assert request.url.params["owner_id"] == f"eq.{OWNER}"
        if request.url.path.endswith("clipforge_jobs"):
            return httpx.Response(200, json=[{"id": JOB, "project_id": PROJECT}])
        return httpx.Response(200, json=[])

    client = client_factory(handler)
    assert client.get(f"/jobs/{JOB}", headers={"Authorization": "Bearer session"}).status_code == 404


def test_save_normalizes_and_passes_atomic_expected_latest(client_factory):
    version = str(uuid4())

    def handler(request):
        auth = authenticated_response(request)
        if auth:
            return auth
        if request.url.path.endswith("clipforge_projects"):
            return httpx.Response(200, json=[project_row()])
        import json
        body = json.loads(request.content)
        assert body["p_owner"] == OWNER and body["p_project"] == PROJECT
        assert body["p_expected"] is None and body["p_base"] is None
        assert body["p_removals"] == [{"start_ms": 200, "end_ms": 500}]
        return httpx.Response(200, json={
            "id": version, "project_id": PROJECT, "base_version_id": None,
            "removals": body["p_removals"], "created_at": "2026-01-01T00:00:00Z",
            "request_payload": {"private": "not exposed"},
        })

    client = client_factory(handler)
    response = client.post(f"/projects/{PROJECT}/versions", headers={
        "Authorization": "Bearer session", "Idempotency-Key": "save-1",
    }, json={
        "base_version_id": None, "expected_latest_version_id": None,
        "removals": [{"start_ms": 400, "end_ms": 500}, {"start_ms": 200, "end_ms": 400}],
    })
    assert response.status_code == 200
    assert "request_payload" not in response.json()


@pytest.mark.parametrize("rpc_error", ["save_conflict", "idempotency_conflict"])
def test_save_conflict_safe_envelope(client_factory, rpc_error):
    def handler(request):
        auth = authenticated_response(request)
        if auth:
            return auth
        if request.url.path.endswith("clipforge_projects"):
            return httpx.Response(200, json=[project_row()])
        return httpx.Response(400, json={"code": "P0001", "message": rpc_error})

    client = client_factory(handler)
    response = client.post(f"/projects/{PROJECT}/versions", headers={
        "Authorization": "Bearer session", "Idempotency-Key": "save-1",
    }, json={"base_version_id": None, "expected_latest_version_id": None, "removals": []})
    assert response.status_code == 409
    assert response.json()["detail"]["code"] == rpc_error


def test_schema_missing_health_and_product_errors_are_visible(client_factory):
    def handler(request):
        auth = authenticated_response(request)
        if auth:
            return auth
        return httpx.Response(404, json={"code": "PGRST205", "message": "private upstream details"})

    client = client_factory(handler)
    health = client.get("/health")
    assert health.json()["status"] == "setup_required"
    response = client.get("/projects", headers={"Authorization": "Bearer session"})
    assert response.status_code == 503
    assert response.json()["detail"]["code"] == "setup_required"
    assert "private" not in response.text


def test_validation_http_and_missing_key_errors_use_envelopes(client_factory):
    client = client_factory(lambda request: authenticated_response(request))
    headers = {"Authorization": "Bearer session"}
    assert client.get("/unknown").json()["detail"]["code"] == "http_error"
    response = client.get("/projects/not-a-uuid", headers=headers)
    assert response.status_code == 422
    assert response.json()["detail"]["code"] == "invalid_request"
    response = client.post(f"/projects/{PROJECT}/suggestions", headers=headers)
    assert response.json()["detail"]["code"] == "invalid_idempotency_key"


def test_production_cors_does_not_include_development_origins():
    assert settings(frontend_origin="https://clipforge.example").cors_origins() == ["https://clipforge.example"]
    assert len(settings().cors_origins()) == 2


def test_project_job_recovery_owner_scope_order_limit_and_exact_result(client_factory):
    version_id = str(uuid4())

    def handler(request):
        auth = authenticated_response(request)
        if auth:
            return auth
        if request.url.path.endswith("clipforge_projects"):
            return httpx.Response(200, json=[project_row()])
        assert request.url.params["owner_id"] == f"eq.{OWNER}"
        assert request.url.params["project_id"] == f"eq.{PROJECT}"
        assert request.url.params["order"] == "created_at.desc,id.desc"
        assert request.url.params["limit"] == "100"
        return httpx.Response(200, json=[{
            "id": JOB, "project_id": PROJECT, "owner_id": OWNER,
            "type": "export", "status": "succeeded", "stage": "complete",
            "error": None, "result": {"version_id": version_id},
            "snapshot": {"not": "exposed"}, "active_token": "not-exposed",
        }, {
            "id": str(uuid4()), "project_id": PROJECT,
            "type": "suggest", "status": "queued", "stage": "queued", "error": None, "result": None,
        }])

    client = client_factory(handler)
    response = client.get(f"/projects/{PROJECT}/jobs", headers={"Authorization": "Bearer session"})
    assert response.status_code == 200
    assert response.json()[0]["result"] == {"version_id": version_id}
    assert response.json()[0]["error"] is None
    assert response.json()[1]["result"] is None
    assert "snapshot" not in response.text and "active_token" not in response.text


def test_project_job_recovery_rejects_other_owner_before_job_query(client_factory):
    def handler(request):
        auth = authenticated_response(request)
        if auth:
            return auth
        assert request.url.path.endswith("clipforge_projects")
        return httpx.Response(200, json=[])

    client = client_factory(handler)
    response = client.get(f"/projects/{PROJECT}/jobs", headers={"Authorization": "Bearer session"})
    assert response.status_code == 404


def test_unhandled_failures_do_not_escape_or_log_secret_exception_text(client_factory, caplog):
    def handler(request):
        auth = authenticated_response(request)
        if auth:
            return auth
        raise RuntimeError("https://provider.test?key=DO-NOT-LOG-THIS")

    client = client_factory(handler)
    client.raise_server_exceptions = True
    response = client.get("/projects", headers={"Authorization": "Bearer session"})
    assert response.status_code == 500
    assert response.json()["detail"]["code"] == "internal_error"
    assert "RuntimeError" in caplog.text
    assert "DO-NOT-LOG-THIS" not in caplog.text and "DO-NOT-LOG-THIS" not in response.text


def deletion_row(state="pending"):
    return {
        "id": str(uuid4()), "owner_id": OWNER, "project_id": PROJECT,
        "status": state, "purge_after": "2026-01-01T02:05:00Z",
        "project_removed": state == "deleted", "active_token": "private-lease",
        "error": {"code": "deletion_cleanup_failed", "message": "Retry deletion."} if state == "failed" else None,
        "phase": "complete" if state == "deleted" else "queued",
    }


@pytest.mark.parametrize("state,code", [("pending", 202), ("deleted", 200)])
def test_delete_is_owner_scoped_intrinsically_idempotent_and_dto_only(client_factory, state, code):
    receipt = deletion_row(state)

    def handler(request):
        auth = authenticated_response(request)
        if auth:
            return auth
        assert request.url.path.endswith("/rpc/clipforge_request_deletion")
        assert json.loads(request.content) == {"p_owner": OWNER, "p_project": PROJECT}
        return httpx.Response(200, json=receipt)

    client = client_factory(handler)
    for _ in range(2):
        response = client.delete(f"/projects/{PROJECT}", headers={"Authorization": "Bearer session"})
        assert response.status_code == code
        assert set(response.json()) == {"status", "message", "purge_after", "error", "phase"}
        assert response.json()["status"] == state and response.json()["error"] is None
        assert "private-lease" not in response.text
    if state == "deleted":
        assert response.json()["purge_after"] is None


@pytest.mark.parametrize("error,code", [("not_found", 404), ("project_busy", 409)])
def test_delete_idor_and_busy_errors_never_touch_storage(client_factory, error, code):
    def handler(request):
        auth = authenticated_response(request)
        if auth:
            return auth
        assert request.url.path.endswith("/rpc/clipforge_request_deletion")
        assert json.loads(request.content)["p_owner"] == OWNER
        return httpx.Response(400, json={"code": "P0001", "message": error})

    response = client_factory(handler).delete(f"/projects/{PROJECT}", headers={"Authorization": "Bearer session"})
    assert response.status_code == code and response.json()["detail"]["code"] == error


@pytest.mark.parametrize("state,expected", [("pending", "pending"), ("running", "pending"), ("failed", "failed"), ("deleted", "deleted")])
def test_deletion_get_is_pure_poll_and_returns_failed_or_deleted_receipts(client_factory, state, expected):
    receipt = deletion_row(state)

    def handler(request):
        auth = authenticated_response(request)
        if auth:
            return auth
        assert request.url.path.endswith("/rpc/clipforge_get_deletion")
        assert json.loads(request.content) == {"p_owner": OWNER, "p_project": PROJECT}
        return httpx.Response(200, json=receipt)

    client = client_factory(handler)
    for _ in range(2):
        response = client.get(f"/projects/{PROJECT}/deletion", headers={"Authorization": "Bearer session"})
        assert response.status_code == 200 and response.json()["status"] == expected
        assert response.json()["error"] == receipt["error"]


def test_delete_cleanup_failure_is_503_even_when_explicit_retry_is_scheduled(client_factory):
    receipt = deletion_row("failed")
    receipt["status"] = "pending"

    def handler(request):
        auth = authenticated_response(request)
        if auth:
            return auth
        assert request.url.path.endswith("/rpc/clipforge_request_deletion")
        return httpx.Response(200, json=receipt)

    response = client_factory(handler).delete(f"/projects/{PROJECT}", headers={"Authorization": "Bearer session"})
    assert response.status_code == 503 and response.json()["detail"]["code"] == "deletion_cleanup_failed"


def test_fenced_project_stays_visible_but_all_access_and_write_paths_reject(client_factory):
    row = project_row()
    row.update(status="deleting", deletion_requested_at="2026-01-01T00:00:00Z")

    def handler(request):
        auth = authenticated_response(request)
        if auth:
            return auth
        if request.url.path.endswith("/clipforge_projects"):
            assert request.url.params["owner_id"] == f"eq.{OWNER}"
            return httpx.Response(200, json=[row])
        if request.url.path.endswith("/clipforge_jobs"):
            return httpx.Response(200, json=[{"id": JOB, "project_id": PROJECT}])
        pytest.fail("A fenced project must not reach storage or mutation RPCs")

    client = client_factory(handler)
    headers = {"Authorization": "Bearer session", "Idempotency-Key": "command"}
    assert client.get("/projects", headers=headers).json()[0]["status"] == "deleting"
    assert client.get(f"/projects/{PROJECT}", headers=headers).json()["status"] == "deleting"
    commands = [
        ("post", f"/projects/{PROJECT}/upload-access", None),
        ("post", f"/projects/{PROJECT}/upload-complete", None),
        ("get", f"/projects/{PROJECT}/source-access", None),
        ("post", f"/projects/{PROJECT}/suggestions", None),
        ("get", f"/projects/{PROJECT}/versions", None),
        ("get", f"/projects/{PROJECT}/jobs", None),
        ("post", f"/projects/{PROJECT}/versions", {"base_version_id": None, "expected_latest_version_id": None, "removals": []}),
        ("post", f"/projects/{PROJECT}/exports", {"version_id": str(uuid4())}),
        ("get", f"/jobs/{JOB}", None), ("get", f"/jobs/{JOB}/download-access", None),
    ]
    for method, path, body in commands:
        response = client.request(method, path, headers=headers, json=body)
        assert response.status_code == 409 and response.json()["detail"]["code"] == "project_deleting"


def test_missing_followup_migration_gates_health_and_existing_product_routes(client_factory):
    def handler(request):
        if request.url.path.endswith("/rpc/clipforge_deletion_v2_schema"):
            return httpx.Response(404, json={"code": "PGRST202", "message": "private details"})
        auth = authenticated_response(request)
        if auth:
            return auth
        assert request.url.path.endswith("/rpc/clipforge_health")
        return httpx.Response(200, json={"ready": True})

    client = client_factory(handler)
    assert client.get("/health").json()["status"] == "setup_required"
    response = client.get("/projects", headers={"Authorization": "Bearer session"})
    assert response.status_code == 503 and response.json()["detail"]["code"] == "setup_required"
    assert "private" not in response.text


@pytest.mark.parametrize("phase", ["queued", "initial_cleanup", "waiting_for_expiry", "final_cleanup", None])
def test_pending_phase_never_becomes_terminal_even_with_removed_metadata(client_factory, phase):
    receipt = {**deletion_row(), "phase": phase, "project_removed": True}

    def handler(request):
        auth = authenticated_response(request)
        if auth:
            return auth
        assert request.url.path.endswith("/rpc/clipforge_get_deletion")
        return httpx.Response(200, json=receipt)

    response = client_factory(handler).get(f"/projects/{PROJECT}/deletion", headers={"Authorization": "Bearer session"})
    assert response.status_code == 200
    assert response.json()["status"] == "pending" and response.json()["phase"] == phase
    assert response.json()["purge_after"] == receipt["purge_after"]


@pytest.mark.parametrize("state,phase", [
    ("pending", "complete"), ("deleted", "initial_cleanup"), ("pending", "unknown"), ("pending", {}),
])
def test_inconsistent_phase_confirmation_fails_closed(client_factory, state, phase):
    receipt = {**deletion_row(state), "phase": phase}

    def handler(request):
        return authenticated_response(request) or httpx.Response(200, json=receipt)

    response = client_factory(handler).get(f"/projects/{PROJECT}/deletion", headers={"Authorization": "Bearer session"})
    assert response.status_code == 503 and response.json()["detail"]["code"] == "deletion_cleanup_failed"


def test_old_receipt_shape_is_safe_and_polling_needs_no_project_row(client_factory):
    receipt = deletion_row()
    receipt.pop("phase")

    def handler(request):
        return authenticated_response(request) or httpx.Response(200, json=receipt)

    response = client_factory(handler).get(f"/projects/{PROJECT}/deletion", headers={"Authorization": "Bearer session"})
    assert response.status_code == 200 and response.json()["phase"] is None
    assert response.json()["status"] == "pending" and "first" not in response.json()["message"]


@pytest.mark.parametrize("fenced", [False, True])
def test_upload_reservation_precedes_token_issuance_and_closes_delete_race(client_factory, fenced):
    row = project_row()
    row["status"] = "uploading"
    row["upload_access_until"] = (datetime.now(timezone.utc) + timedelta(hours=2, minutes=5)).isoformat()
    reserved = False
    minted = False

    def handler(request):
        nonlocal reserved, minted
        auth = authenticated_response(request)
        if auth:
            return auth
        if request.url.path.endswith("/clipforge_projects"):
            return httpx.Response(200, json=[row])
        if request.url.path.endswith("/rpc/clipforge_reserve_upload"):
            assert json.loads(request.content) == {"p_owner": OWNER, "p_project": PROJECT}
            reserved = True
            if fenced:
                return httpx.Response(400, json={"code": "P0001", "message": "project_deleting"})
            return httpx.Response(200, json=row)
        if request.url.path.endswith("/rpc/clipforge_finalize_upload"):
            assert minted
            body = json.loads(request.content)
            assert body["p_owner"] == OWNER and body["p_project"] == PROJECT
            assert datetime.fromisoformat(body["p_expires_at"]) > datetime.now(timezone.utc)
            return httpx.Response(200, json=row)
        assert reserved and not fenced
        assert request.url.path.endswith(f"/{OWNER}/{PROJECT}/source.mp4")
        assert json.loads(request.content) == {"upsert": False}
        payload = base64.urlsafe_b64encode(json.dumps({
            "exp": int((datetime.now(timezone.utc) + timedelta(hours=2)).timestamp()),
        }).encode()).decode().rstrip("=")
        minted = True
        return httpx.Response(200, json={"token": f"header.{payload}.signature"})

    response = client_factory(handler).post(f"/projects/{PROJECT}/upload-access", headers={"Authorization": "Bearer session"})
    assert response.status_code == (409 if fenced else 200)
    if fenced:
        assert response.json()["detail"]["code"] == "project_deleting"


@pytest.mark.parametrize("expiry", ["beyond_provider_bound", "expired", "invalid"])
def test_malformed_or_unbounded_provider_token_never_reaches_finalization(client_factory, expiry):
    row = project_row()
    row.update(status="uploading", upload_access_until=(datetime.now(timezone.utc) + timedelta(hours=2, minutes=5)).isoformat())

    def handler(request):
        auth = authenticated_response(request)
        if auth:
            return auth
        if request.url.path.endswith("/clipforge_projects"):
            return httpx.Response(200, json=[row])
        if request.url.path.endswith("/rpc/clipforge_reserve_upload"):
            return httpx.Response(200, json=row)
        if expiry == "invalid":
            return httpx.Response(200, json={"token": "not-a-jwt"})
        assert "/storage/" in request.url.path
        delta = timedelta(hours=3) if expiry == "beyond_provider_bound" else timedelta(seconds=-1)
        payload = base64.urlsafe_b64encode(json.dumps({
            "exp": int((datetime.now(timezone.utc) + delta).timestamp()),
        }).encode()).decode().rstrip("=")
        return httpx.Response(200, json={"token": f"header.{payload}.signature"})

    response = client_factory(handler).post(f"/projects/{PROJECT}/upload-access", headers={"Authorization": "Bearer session"})
    assert response.status_code == 503 and response.json()["detail"]["code"] == "storage_unavailable"
    assert "token" not in response.json()


@pytest.mark.parametrize("final_error", [None, "project_deleting", "upstream_unavailable", "malformed_success"])
def test_delayed_signer_actual_expiry_is_finalized_or_capability_is_discarded(client_factory, final_error):
    row = project_row()
    row.update(status="uploading", upload_access_until=(datetime.now(timezone.utc) + timedelta(hours=1, minutes=55)).isoformat())
    expiry = int((datetime.now(timezone.utc) + timedelta(hours=2)).timestamp())
    payload = base64.urlsafe_b64encode(json.dumps({"exp": expiry}).encode()).decode().rstrip("=")
    calls = []

    def handler(request):
        auth = authenticated_response(request)
        if auth:
            return auth
        calls.append(request.url.path)
        if request.url.path.endswith("/clipforge_projects"):
            return httpx.Response(200, json=[row])
        if request.url.path.endswith("/rpc/clipforge_reserve_upload"):
            return httpx.Response(200, json=row)
        if "/storage/" in request.url.path:
            return httpx.Response(200, json={"token": f"header.{payload}.signature"})
        assert request.url.path.endswith("/rpc/clipforge_finalize_upload")
        assert "/storage/" in calls[-2]
        params = json.loads(request.content)
        assert params["p_owner"] == OWNER and params["p_project"] == PROJECT
        assert datetime.fromisoformat(params["p_expires_at"]).timestamp() == expiry
        if final_error == "project_deleting":
            return httpx.Response(400, json={"code": "P0001", "message": "project_deleting"})
        if final_error == "malformed_success":
            return httpx.Response(200, json=row)
        if final_error:
            return httpx.Response(503, json={"message": "private finalization failure"})
        row["upload_access_until"] = (datetime.fromtimestamp(expiry, timezone.utc) + timedelta(minutes=5)).isoformat()
        return httpx.Response(200, json=row)

    response = client_factory(handler).post(f"/projects/{PROJECT}/upload-access", headers={"Authorization": "Bearer session"})
    assert response.status_code == (200 if final_error is None else 409 if final_error == "project_deleting" else 503)
    if final_error:
        assert "token" not in response.json() and payload not in response.text


def test_delete_openapi_documents_pending_and_deleted_with_same_contract_dto():
    operation = app.openapi()["paths"]["/projects/{project_id}"]["delete"]
    schemas = [operation["responses"][status]["content"]["application/json"]["schema"] for status in ("200", "202")]
    assert schemas[0] == schemas[1] == {"$ref": "#/components/schemas/DeletionStatus"}
    assert not any(parameter["name"] == "Idempotency-Key" for parameter in operation["parameters"])


def test_inconsistent_deleted_receipt_cannot_hide_known_cleanup_error(client_factory):
    receipt = deletion_row("failed")
    receipt.update(status="deleted", project_removed=True)

    def handler(request):
        auth = authenticated_response(request)
        if auth:
            return auth
        assert request.url.path.endswith("/rpc/clipforge_get_deletion")
        return httpx.Response(200, json=receipt)

    response = client_factory(handler).get(f"/projects/{PROJECT}/deletion", headers={"Authorization": "Bearer session"})
    assert response.status_code == 503 and response.json()["detail"]["code"] == "deletion_cleanup_failed"
