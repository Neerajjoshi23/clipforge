"""Two-phase deletion against real, isolated network-disabled PostgreSQL."""

from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
from uuid import uuid4

import pytest
import httpx

from clipforge.integrations.repository import Repository
from clipforge.core.settings import Settings
from clipforge.worker import Lease, run_deletion_once

from test_sql import database, db, isolated_database, literal, owners


def expire_final_deadline(db, receipt, *, clean=False):
    clean_sql = ",clean_since=clock_timestamp()-interval '6 minutes'" if clean else ""
    db.execute(
        "update public.clipforge_deletions set purge_after=clock_timestamp()-interval '1 second',"
        f"available_at=clock_timestamp(){clean_sql} where id={literal(receipt['id'])};"
    )


@pytest.mark.parametrize("removed", [0, 3])
def test_first_pass_is_due_now_but_cannot_finalize_before_outstanding_grants(db, owners, removed):
    owner, _ = owners
    project = db.ready_project(owner)
    version = db.rpc("clipforge_save_version", owner, project, "saved", None, None, [])
    receipt = db.rpc("clipforge_request_deletion", owner, project)
    deadline = receipt["purge_after"]
    assert datetime.fromisoformat(receipt["available_at"]) <= datetime.now(timezone.utc)
    assert datetime.fromisoformat(deadline) > datetime.now(timezone.utc)
    lease = db.rpc("clipforge_deletion_claim", 30)
    assert lease["id"] == receipt["id"] and lease["phase"] == "initial_cleanup"
    denied = db.execute(
        f"set clipforge.deletion_token={literal(lease['active_token'])};"
        f"delete from public.clipforge_projects where id={literal(project)};", check=False,
    )
    assert denied.returncode and "immutable_source" in denied.stderr
    assert db.rpc("clipforge_deletion_finish", lease["id"], lease["active_token"], removed, None, False)
    waiting = db.rpc("clipforge_get_deletion", owner, project)
    assert waiting["phase"] == "waiting_for_expiry" and waiting["status"] == "pending"
    assert waiting["clean_since"] is None and waiting["purge_after"] == deadline
    assert db.rpc("clipforge_deletion_claim", 30) is None
    assert db.execute("select id from public.clipforge_versions;").stdout.strip() == version["id"]
    before = db.rpc("clipforge_get_deletion", owner, project)
    assert db.rpc("clipforge_get_deletion", owner, project) == before
    expire_final_deadline(db, receipt)
    final = db.rpc("clipforge_deletion_claim", 30)
    assert final["phase"] == "final_cleanup"
    # A late upload is removed in this sweep, but not forgotten immediately.
    assert db.rpc("clipforge_deletion_finish", final["id"], final["active_token"], 1, None, False)
    assert db.rpc("clipforge_get_deletion", owner, project)["status"] == "pending"
    expire_final_deadline(db, receipt, clean=True)
    final = db.rpc("clipforge_deletion_claim", 30)
    assert db.rpc("clipforge_deletion_finish", final["id"], final["active_token"], 0, None, False)
    complete = db.rpc("clipforge_get_deletion", owner, project)
    assert complete["status"] == "deleted" and complete["phase"] == "complete"
    assert complete["project_removed"] and db.rpc("clipforge_request_deletion", owner, project)["id"] == receipt["id"]
    assert db.execute("select count(*) from public.clipforge_projects;").stdout.strip() == "0"


def test_final_phase_cannot_bypass_deadline_even_with_an_active_lease(db, owners):
    owner, _ = owners
    project = db.ready_project(owner)
    receipt = db.rpc("clipforge_request_deletion", owner, project)
    lease = db.rpc("clipforge_deletion_claim", 30)
    db.execute(f"update public.clipforge_deletions set phase='final_cleanup' where id={literal(receipt['id'])};")
    refused = db.execute(
        f"select public.clipforge_deletion_finish({literal(lease['id'])},{literal(lease['active_token'])},0,null,false);",
        check=False,
    )
    assert refused.returncode and "invalid_job" in refused.stderr
    assert db.execute("select count(*) from public.clipforge_projects;").stdout.strip() == "1"
    assert not db.rpc("clipforge_get_deletion", owner, project)["project_removed"]


def test_initial_cleanup_takes_next_free_slot_without_overlapping_media(db, owners):
    owner, _ = owners
    deleting, active = db.ready_project(owner), db.ready_project(owner)
    receipt = db.rpc("clipforge_request_deletion", owner, deleting)
    queued = db.rpc("clipforge_enqueue", owner, active, "suggest", "media", {})
    first = db.rpc("clipforge_deletion_claim", 30)
    assert first["id"] == receipt["id"] and first["phase"] == "initial_cleanup"
    assert db.rpc("clipforge_claim", 30) is None
    assert db.rpc("clipforge_deletion_finish", first["id"], first["active_token"], 0, None, False)
    assert db.rpc("clipforge_claim", 30)["id"] == queued["id"]
    expire_final_deadline(db, receipt)
    assert db.rpc("clipforge_deletion_claim", 30) is None


def test_still_valid_finalized_upload_grant_allows_first_pass_not_finalization(db, owners):
    owner, _ = owners
    project = db.rpc("clipforge_create_project", owner, "Uploading", "source.mp4")["id"]
    db.rpc("clipforge_reserve_upload", owner, project)
    expiry = datetime.now(timezone.utc) + timedelta(hours=2, seconds=30)
    grant = db.rpc("clipforge_finalize_upload", owner, project, expiry.isoformat())
    receipt = db.rpc("clipforge_request_deletion", owner, project)
    assert datetime.fromisoformat(receipt["purge_after"]) >= datetime.fromisoformat(grant["upload_access_until"])
    lease = db.rpc("clipforge_deletion_claim", 30)
    assert lease["phase"] == "initial_cleanup"
    assert db.rpc("clipforge_deletion_finish", lease["id"], lease["active_token"], 1, None, False)
    assert db.rpc("clipforge_get_deletion", owner, project)["phase"] == "waiting_for_expiry"
    assert db.rpc("clipforge_deletion_claim", 30) is None
    denied = db.execute(
        f"select public.clipforge_finalize_upload({literal(owner)},{literal(project)},{literal(expiry.isoformat())});",
        check=False,
    )
    assert denied.returncode and "project_deleting" in denied.stderr


def test_actual_worker_storage_pass_retry_and_late_upload_need_final_sql_verification(db, owners, monkeypatch):
    owner, foreign = owners
    project = db.ready_project(owner)
    receipt = db.rpc("clipforge_request_deletion", owner, project)
    root = f"{owner}/{project}/"
    unrelated = f"{foreign}/{uuid4()}/source.mp4"
    objects = {root + "source.mp4", unrelated}
    failing = True

    def storage(request):
        body = json.loads(request.content)
        if request.method == "POST":
            assert body["prefix"] == root.rstrip("/")
            return httpx.Response(200, json=[
                {"name": key[len(root):], "id": str(uuid4()), "metadata": {}}
                for key in sorted(objects) if key.startswith(root)
            ])
        assert request.method == "DELETE" and all(key.startswith(root) for key in body["prefixes"])
        if failing:
            return httpx.Response(503, json={"message": "Fixture failure"})
        objects.difference_update(body["prefixes"])
        return httpx.Response(200, json=[])

    settings = Settings(
        _env_file=None, supabase_url="https://fixture.test",
        supabase_publishable_key="fixture-public", supabase_secret_key="fixture-private",
    )
    repo = Repository(settings, httpx.Client(transport=httpx.MockTransport(storage)))
    monkeypatch.setattr(repo, "rpc", lambda name, params: db.rpc(name, *params.values()))
    monkeypatch.setattr(Lease, "__enter__", lambda self: self)
    monkeypatch.setattr(Lease, "__exit__", lambda *_: None)
    try:
        assert run_deletion_once(repo, settings)
        error = db.rpc("clipforge_get_deletion", owner, project)
        assert error["error"]["code"] == "deletion_cleanup_failed" and root + "source.mp4" in objects
        assert error["phase"] == "initial_cleanup" and error["purge_after"] == receipt["purge_after"]
        failing = False
        db.execute(f"update public.clipforge_deletions set available_at=clock_timestamp() where id={literal(receipt['id'])};")
        assert run_deletion_once(repo, settings)
        assert objects == {unrelated}
        assert db.rpc("clipforge_get_deletion", owner, project)["phase"] == "waiting_for_expiry"
        objects.add(root + "late.mp4")  # Already-authorized upload finishes after the first pass.
        assert not run_deletion_once(repo, settings)
        expire_final_deadline(db, receipt)
        assert run_deletion_once(repo, settings)
        assert objects == {unrelated}
        assert not db.rpc("clipforge_get_deletion", owner, project)["project_removed"]
        expire_final_deadline(db, receipt, clean=True)
        assert run_deletion_once(repo, settings)
        assert db.rpc("clipforge_get_deletion", owner, project)["phase"] == "complete"
        assert db.execute("select count(*) from public.clipforge_projects;").stdout.strip() == "0"
    finally:
        repo.close()


@pytest.mark.parametrize("transient", [False, True])
def test_first_pass_failure_and_stale_results_preserve_fence_deadline_and_retry(db, owners, transient):
    owner, _ = owners
    project = db.ready_project(owner)
    receipt = db.rpc("clipforge_request_deletion", owner, project)
    lease = db.rpc("clipforge_deletion_claim", 30)
    error = {"code": "deletion_cleanup_failed", "message": "Initial storage cleanup failed."}
    assert db.rpc("clipforge_deletion_finish", lease["id"], lease["active_token"], 0, error, transient)
    failed = db.rpc("clipforge_get_deletion", owner, project)
    assert failed["error"] == error and failed["phase"] == "initial_cleanup"
    assert failed["status"] == ("pending" if transient else "failed")
    assert failed["purge_after"] == receipt["purge_after"] and not failed["project_removed"]
    assert not db.rpc("clipforge_deletion_finish", lease["id"], lease["active_token"], 0, None, False)
    retry = db.rpc("clipforge_request_deletion", owner, project)
    assert retry["id"] == receipt["id"] and retry["error"] == error
    db.execute(f"update public.clipforge_deletions set available_at=clock_timestamp() where id={literal(receipt['id'])};")
    next_lease = db.rpc("clipforge_deletion_claim", 30)
    assert next_lease["phase"] == "initial_cleanup" and next_lease["active_token"] != lease["active_token"]
    assert db.rpc("clipforge_deletion_finish", next_lease["id"], next_lease["active_token"], 0, None, False)
    assert db.rpc("clipforge_get_deletion", owner, project)["phase"] == "waiting_for_expiry"


def test_legacy_pending_is_immediate_but_failed_receipts_are_not_auto_retried():
    with isolated_database(("001_clipforge.sql", "002_project_deletion.sql")) as legacy:
        owner = str(uuid4())
        legacy.execute(f"insert into auth.users values({literal(owner)});")
        first, second, third = legacy.ready_project(owner), legacy.ready_project(owner), legacy.ready_project(owner)
        pending = legacy.rpc("clipforge_request_deletion", owner, first)
        failed = legacy.rpc("clipforge_request_deletion", owner, second)
        retrying = legacy.rpc("clipforge_request_deletion", owner, third)
        error = '{"code":"deletion_cleanup_failed","message":"Existing failure."}'
        legacy.execute(
            f"update public.clipforge_deletions set status='failed',attempts=3,error='{error}'::jsonb"
            f" where id={literal(failed['id'])};"
        )
        legacy.execute(
            f"update public.clipforge_deletions set attempts=1,error='{error}'::jsonb,"
            "available_at=clock_timestamp()+interval '30 seconds'"
            f" where id={literal(retrying['id'])};"
        )
        backoff = legacy.rpc("clipforge_get_deletion", owner, third)["available_at"]
        migration = Path(__file__).resolve().parents[2] / "supabase" / "migrations" / "003_immediate_deletion_cleanup.sql"
        legacy.execute(migration.read_text(encoding="utf-8"))
        assert legacy.rpc("clipforge_deletion_v2_schema") is True
        assert legacy.rpc("clipforge_get_deletion", owner, third)["available_at"] == backoff
        lease = legacy.rpc("clipforge_deletion_claim", 30)
        assert lease["id"] == pending["id"] and lease["phase"] == "initial_cleanup"
        assert lease["purge_after"] == pending["purge_after"]
        assert legacy.rpc("clipforge_deletion_finish", lease["id"], lease["active_token"], 0, None, False)
        assert legacy.rpc("clipforge_deletion_claim", 30) is None
        retained = legacy.rpc("clipforge_get_deletion", owner, second)
        assert retained["status"] == "failed" and retained["attempts"] == 3 and retained["error"]["message"] == "Existing failure."
        retry = legacy.rpc("clipforge_request_deletion", owner, second)
        assert retry["id"] == failed["id"] and retry["error"] == retained["error"]
        assert legacy.rpc("clipforge_deletion_claim", 30)["id"] == failed["id"]
        denied = legacy.execute("set role authenticated; select public.clipforge_deletion_v2_schema();", check=False)
        assert denied.returncode and "permission denied" in denied.stderr


def test_migration_refuses_running_legacy_worker_without_partial_schema():
    with isolated_database(("001_clipforge.sql", "002_project_deletion.sql")) as legacy:
        owner = str(uuid4())
        legacy.execute(f"insert into auth.users values({literal(owner)});")
        project = legacy.ready_project(owner)
        receipt = legacy.rpc("clipforge_request_deletion", owner, project)
        expire_final_deadline(legacy, receipt)
        assert legacy.rpc("clipforge_deletion_claim", 30)["id"] == receipt["id"]
        migration = Path(__file__).resolve().parents[2] / "supabase" / "migrations" / "003_immediate_deletion_cleanup.sql"
        refused = legacy.execute(migration.read_text(encoding="utf-8"), check=False)
        assert refused.returncode and "migration_requires_quiesced_workers" in refused.stderr
        assert legacy.execute(
            "select count(*) from information_schema.columns where table_name='clipforge_deletions' and column_name='phase';"
        ).stdout.strip() == "0"
