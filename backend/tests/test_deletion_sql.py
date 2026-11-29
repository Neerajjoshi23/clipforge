from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path

import pytest

from test_sql import database, db, json_literal, literal, owners


def due(db, operation, *, clean=False):
    clean_sql = ",clean_since=clock_timestamp()-interval '6 minutes'" if clean else ""
    db.execute(
        "update public.clipforge_deletions set purge_after=clock_timestamp()-interval '1 second',"
        f"available_at=clock_timestamp(){clean_sql} where id={literal(operation['id'])};"
    )


@pytest.mark.parametrize("status", ["uploading", "failed", "ready"])
def test_owner_deletion_fences_all_source_states_and_preserves_until_purge(db, owners, status):
    owner, foreign = owners
    if status == "ready":
        project = db.ready_project(owner)
    else:
        project = db.rpc("clipforge_create_project", owner, "Delete", "source.mp4")["id"]
        if status == "failed":
            db.execute(f"update public.clipforge_projects set status='failed' where id={literal(project)};")
    denied = db.execute(
        f"select public.clipforge_request_deletion({literal(foreign)},{literal(project)});", check=False,
    )
    assert denied.returncode and "not_found" in denied.stderr
    assert db.execute("select count(*) from public.clipforge_deletions;").stdout.strip() == "0"
    operation = db.rpc("clipforge_request_deletion", owner, project)
    assert operation["status"] == "pending"
    assert datetime.fromisoformat(operation["purge_after"]) > datetime.now(timezone.utc) + timedelta(minutes=124)
    assert db.execute("select count(*) from public.clipforge_projects;").stdout.strip() == "1"
    assert db.execute("select status from public.clipforge_projects;").stdout.strip() == "deleting"
    assert db.rpc("clipforge_request_deletion", owner, project)["id"] == operation["id"]
    first_pass = db.rpc("clipforge_deletion_claim", 30)
    assert first_pass["phase"] == "initial_cleanup"
    assert db.rpc("clipforge_deletion_finish", first_pass["id"], first_pass["active_token"], 0, None, False)
    assert db.rpc("clipforge_get_deletion", owner, project)["phase"] == "waiting_for_expiry"
    blocked = db.execute(
        f"select public.clipforge_reserve_upload({literal(owner)},{literal(project)});", check=False,
    )
    assert blocked.returncode and "project_deleting" in blocked.stderr
    blocked = db.execute(
        f"select public.clipforge_enqueue({literal(owner)},{literal(project)},'suggest','late','{{}}');", check=False,
    )
    assert blocked.returncode and "project_deleting" in blocked.stderr


def test_queued_or_running_jobs_reject_deletion_without_fencing(db, owners):
    owner, _ = owners
    project = db.ready_project(owner)
    db.rpc("clipforge_enqueue", owner, project, "suggest", "active", {})
    for _ in range(2):
        busy = db.execute(
            f"select public.clipforge_request_deletion({literal(owner)},{literal(project)});", check=False,
        )
        assert busy.returncode and "project_busy" in busy.stderr
        assert db.execute("select count(*) from public.clipforge_deletions;").stdout.strip() == "0"
        assert db.execute("select deletion_requested_at is null from public.clipforge_projects;").stdout.strip() == "t"
        db.rpc("clipforge_claim", 30)


def test_deletion_transaction_removes_versions_jobs_project_but_keeps_owner_tombstone(db, owners):
    owner, foreign = owners
    project = db.ready_project(owner)
    untouched = db.ready_project(foreign)
    first = db.rpc("clipforge_save_version", owner, project, "first", None, None, [])
    db.rpc("clipforge_save_version", owner, project, "second", first["id"], first["id"], [])
    job = db.rpc("clipforge_enqueue", owner, project, "export", "export", {"version_id": first["id"]})
    running = db.rpc("clipforge_claim", 30)
    key = f"{owner}/{project}/exports/{job['id']}/{running['active_token']}.mp4"
    assert db.rpc("clipforge_finish", job["id"], running["active_token"],
                  {"version_id": first["id"]}, None, False, key, None, None)
    operation = db.rpc("clipforge_request_deletion", owner, project)
    hidden = db.execute(
        f"set role authenticated; set request.jwt.claim.sub={literal(owner)};"
        "select count(*) from public.clipforge_projects;"
        "select count(*) from public.clipforge_versions;"
        "select count(*) from public.clipforge_jobs;"
    ).stdout.strip().splitlines()[-3:]
    assert hidden == ["1", "0", "0"]
    due(db, operation)
    lease = db.rpc("clipforge_deletion_claim", 30)
    assert db.rpc("clipforge_deletion_scope", lease["id"], lease["active_token"])["owner_id"] == owner
    assert db.rpc("clipforge_deletion_finish", lease["id"], lease["active_token"], 3, None, False)
    assert db.execute("select count(*) from public.clipforge_versions;").stdout.strip() == "2"
    due(db, operation, clean=True)
    lease = db.rpc("clipforge_deletion_claim", 30)
    assert db.rpc("clipforge_deletion_finish", lease["id"], lease["active_token"], 0, None, False)
    assert db.execute("select count(*) from public.clipforge_versions;").stdout.strip() == "0"
    assert db.execute("select count(*) from public.clipforge_jobs;").stdout.strip() == "0"
    assert db.execute("select id from public.clipforge_projects;").stdout.strip() == untouched
    repeated = db.rpc("clipforge_request_deletion", owner, project)
    assert repeated["id"] == operation["id"] and repeated["status"] == "deleted"
    assert repeated["project_removed"] is True
    denied = db.execute(
        f"select public.clipforge_request_deletion({literal(foreign)},{literal(project)});", check=False,
    )
    assert denied.returncode and "not_found" in denied.stderr


def test_stale_attempt_cannot_finalize_and_failure_is_retryable_same_operation(db, owners):
    owner, _ = owners
    project = db.ready_project(owner)
    operation = db.rpc("clipforge_request_deletion", owner, project)
    due(db, operation, clean=True)
    first = db.rpc("clipforge_deletion_claim", 30)
    db.execute(
        f"update public.clipforge_deletions set lease_until=clock_timestamp()-interval '1 second' where id={literal(first['id'])};"
    )
    assert db.rpc("clipforge_deletion_scope", first["id"], first["active_token"]) is None
    assert db.rpc("clipforge_deletion_finish", first["id"], first["active_token"], 0, None, False) is False
    assert db.rpc("clipforge_deletion_claim", 30) is None
    due(db, operation, clean=True)
    second = db.rpc("clipforge_deletion_claim", 30)
    assert second["active_token"] != first["active_token"]
    error = {"code": "deletion_cleanup_failed", "message": "Storage rejected cleanup."}
    assert db.rpc("clipforge_deletion_finish", second["id"], second["active_token"], 0, error, False)
    status = db.execute("select status from public.clipforge_deletions;").stdout.strip()
    assert status == "failed"
    assert db.execute("select count(*) from public.clipforge_projects;").stdout.strip() == "1"
    retry = db.rpc("clipforge_request_deletion", owner, project)
    assert retry["id"] == operation["id"] and retry["status"] == "pending" and retry["attempts"] == 0
    assert retry["error"] == error


def test_global_media_queue_and_deletion_leases_never_overlap(db, owners):
    owner, _ = owners
    deleting = db.ready_project(owner)
    active = db.ready_project(owner)
    operation = db.rpc("clipforge_request_deletion", owner, deleting)
    due(db, operation)
    lease = db.rpc("clipforge_deletion_claim", 30)
    db.rpc("clipforge_enqueue", owner, active, "suggest", "normal", {})
    assert db.rpc("clipforge_claim", 30) is None
    assert db.rpc("clipforge_deletion_finish", lease["id"], lease["active_token"], 0, None, False)
    job = db.rpc("clipforge_claim", 30)
    assert job["project_id"] == active
    assert db.rpc("clipforge_deletion_claim", 30) is None


def test_concurrent_enqueue_vs_deletion_has_only_one_winner(db, owners):
    owner, _ = owners
    project = db.ready_project(owner)
    calls = [
        f"select public.clipforge_request_deletion({literal(owner)},{literal(project)});",
        f"select public.clipforge_enqueue({literal(owner)},{literal(project)},'suggest','racing','{{}}');",
    ]
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda query: db.execute(query, check=False), calls))
    assert sum(result.returncode == 0 for result in results) == 1
    assert any("project_busy" in result.stderr or "project_deleting" in result.stderr for result in results)


def test_upload_reservation_blocks_post_fence_and_is_covered_by_quarantine(db, owners):
    owner, _ = owners
    project = db.rpc("clipforge_create_project", owner, "Upload", "source.mp4")["id"]
    grant = db.rpc("clipforge_reserve_upload", owner, project)
    operation = db.rpc("clipforge_request_deletion", owner, project)
    assert datetime.fromisoformat(operation["purge_after"]) >= datetime.fromisoformat(grant["upload_access_until"])
    blocked = db.execute(
        f"select public.clipforge_reserve_upload({literal(owner)},{literal(project)});", check=False,
    )
    assert blocked.returncode and "project_deleting" in blocked.stderr
    blocked = db.execute(
        f"select public.clipforge_save_version({literal(owner)},{literal(project)},'late',null,null,'[]');", check=False,
    )
    assert blocked.returncode and "project_deleting" in blocked.stderr


def test_browser_and_private_v1_bypass_are_denied(db, owners):
    owner, _ = owners
    project = db.ready_project(owner)
    denied = db.execute(
        f"set role authenticated; select public.clipforge_request_deletion({literal(owner)},{literal(project)});",
        check=False,
    )
    assert denied.returncode and "permission denied" in denied.stderr
    denied = db.execute(
        f"set role service_role; select public._clipforge_v1_enqueue({literal(owner)},{literal(project)},'suggest','bypass','{{}}');",
        check=False,
    )
    assert denied.returncode and "permission denied" in denied.stderr
    operation = db.rpc("clipforge_request_deletion", owner, project)
    denied = db.execute(
        f"set role service_role; delete from public.clipforge_projects where id={literal(project)};", check=False,
    )
    assert denied.returncode and "immutable_source" in denied.stderr
    denied = db.execute(
        f"update public.clipforge_deletions set project_id=gen_random_uuid() where id={literal(operation['id'])};", check=False,
    )
    assert denied.returncode and "invalid_job" in denied.stderr


def test_read_only_security_posture_script_reports_effective_grants_without_user_rows(db, owners):
    script = Path(__file__).resolve().parents[2] / "supabase" / "migrations" / "verify_security_posture.sql"
    output = db.execute(script.read_text(encoding="utf-8")).stdout
    report = json.loads(next(line for line in output.splitlines() if line.startswith("{")))
    assert report["bucket"]["private"] is True and report["bucket"]["limit_is_40_mib"] is True
    assert report["bucket"]["mime_is_mp4_only"] is True
    assert report["predicate_semantics_verified"] is False
    assert report["storage_objects_catalog_present"] is False
    public_rpc = [row for row in report["effective_function_grants"]
                  if row["signature"].startswith("clipforge_request_deletion(")]
    assert {row["role"]: row["execute"] for row in public_rpc} == {
        "anon": False, "authenticated": False, "service_role": True,
    }
    assert all(row["security_definer"] for row in public_rpc)
    assert all(row["search_path"] == "public, pg_temp" for row in public_rpc)
    assert not any(row["execute"] for row in report["effective_function_grants"]
                   if row["signature"].startswith("_clipforge_v1_") and row["role"] == "service_role")
    assert report["required_app_tables_present"] is True
    assert any(row["schema"] == "public" and row["role"] == "service_role"
               and row["usage"] for row in report["effective_schema_grants"])
    finalizer = [row for row in report["effective_function_grants"]
                 if row["signature"].startswith("clipforge_finalize_upload(")]
    assert {row["role"]: row["execute"] for row in finalizer} == {
        "anon": False, "authenticated": False, "service_role": True,
    }
    assert all(row["search_path"] == "public, pg_temp" for row in finalizer)


def test_terminal_reconciliation_retains_failure_and_same_tombstone_retry_without_project(db, owners):
    owner, foreign = owners
    project = db.ready_project(owner)
    operation = db.rpc("clipforge_request_deletion", owner, project)
    due(db, operation, clean=True)
    lease = db.rpc("clipforge_deletion_claim", 30)
    assert db.rpc("clipforge_deletion_finish", lease["id"], lease["active_token"], 0, None, False)
    assert db.execute("select count(*) from public.clipforge_projects;").stdout.strip() == "0"
    terminal = db.rpc("clipforge_get_deletion", owner, project)
    assert terminal["status"] == "deleted" and terminal["project_removed"] is True
    # Hourly reconciliation reclaims the retained receipt, not a recreated project.
    due(db, operation)
    reconcile = db.rpc("clipforge_deletion_claim", 30)
    assert reconcile["id"] == operation["id"] and reconcile["project_removed"] is True
    scope = db.rpc("clipforge_deletion_scope", reconcile["id"], reconcile["active_token"])
    assert scope["owner_id"] == owner and scope["project_id"] == project
    error = {"code": "deletion_cleanup_failed", "message": "Late artifact cleanup failed; retry deletion."}
    assert db.rpc("clipforge_deletion_finish", reconcile["id"], reconcile["active_token"], 0, error, False)
    before = db.rpc("clipforge_get_deletion", owner, project)
    assert before["status"] == "failed" and before["error"] == error
    for _ in range(2):
        assert db.rpc("clipforge_get_deletion", owner, project) == before
    denied = db.execute(
        f"select public.clipforge_get_deletion({literal(foreign)},{literal(project)});", check=False,
    )
    assert denied.returncode and "not_found" in denied.stderr
    retry = db.rpc("clipforge_request_deletion", owner, project)
    assert retry["id"] == operation["id"] and retry["owner_id"] == owner and retry["project_id"] == project
    assert retry["status"] == "pending" and retry["error"] == error and retry["attempts"] == 0
    due(db, operation, clean=True)
    resumed = db.rpc("clipforge_deletion_claim", 30)
    assert resumed["active_token"] != reconcile["active_token"]
    assert db.rpc("clipforge_deletion_finish", resumed["id"], resumed["active_token"], 0, None, False)
    assert db.rpc("clipforge_get_deletion", owner, project)["status"] == "deleted"
    assert db.execute("select count(*) from public.clipforge_projects;").stdout.strip() == "0"


def test_premature_empty_confirmation_and_database_cleanup_failure_cannot_finalize(db, owners):
    owner, _ = owners
    project = db.ready_project(owner)
    version = db.rpc("clipforge_save_version", owner, project, "saved", None, None, [])
    operation = db.rpc("clipforge_request_deletion", owner, project)
    due(db, operation)
    first = db.rpc("clipforge_deletion_claim", 30)
    assert db.rpc("clipforge_deletion_finish", first["id"], first["active_token"], 0, None, False)
    due(db, operation)
    early = db.rpc("clipforge_deletion_claim", 30)
    assert db.rpc("clipforge_deletion_finish", early["id"], early["active_token"], 0, None, False)
    assert db.rpc("clipforge_get_deletion", owner, project)["status"] == "pending"
    assert db.execute("select count(*) from public.clipforge_projects;").stdout.strip() == "1"
    db.execute(
        "create table deletion_test_dependency(version_id uuid references public.clipforge_versions(id));"
        f"insert into deletion_test_dependency values({literal(version['id'])});"
    )
    try:
        due(db, operation, clean=True)
        lease = db.rpc("clipforge_deletion_claim", 30)
        result = db.execute(
            f"select public.clipforge_deletion_finish({literal(lease['id'])},{literal(lease['active_token'])},0,null,false);",
            check=False,
        )
        assert result.returncode and "foreign key constraint" in result.stderr
        assert db.execute("select latest_version_id from public.clipforge_projects;").stdout.strip() == version["id"]
        assert db.execute("select count(*) from public.clipforge_versions;").stdout.strip() == "1"
        assert db.rpc("clipforge_get_deletion", owner, project)["project_removed"] is False
        error = {"code": "deletion_cleanup_failed", "message": "Database cleanup failed; retry deletion."}
        assert db.rpc("clipforge_deletion_finish", lease["id"], lease["active_token"], 0, error, False)
        assert db.rpc("clipforge_get_deletion", owner, project)["status"] == "failed"
    finally:
        db.execute("drop table deletion_test_dependency;")


def test_deletion_restarts_exhaust_bounded_attempts_and_keep_actionable_retry_receipt(db, owners):
    owner, _ = owners
    project = db.ready_project(owner)
    operation = db.rpc("clipforge_request_deletion", owner, project)
    for attempt in range(1, 4):
        due(db, operation)
        lease = db.rpc("clipforge_deletion_claim", 30)
        assert lease["attempts"] == attempt
        db.execute(
            f"update public.clipforge_deletions set lease_until=clock_timestamp()-interval '1 second' where id={literal(lease['id'])};"
        )
        assert db.rpc("clipforge_deletion_claim", 30) is None
    failed = db.rpc("clipforge_get_deletion", owner, project)
    assert failed["status"] == "failed" and failed["attempts"] == 3
    assert failed["error"]["code"] == "deletion_cleanup_failed"
    retry = db.rpc("clipforge_request_deletion", owner, project)
    assert retry["id"] == operation["id"] and retry["attempts"] == 0 and retry["error"] == failed["error"]


def test_upload_finalization_covers_actual_expiry_and_denies_other_owner_or_closed_source(db, owners):
    owner, foreign = owners
    project = db.rpc("clipforge_create_project", owner, "Delayed signer", "source.mp4")["id"]
    assert db.rpc("clipforge_deletion_schema") is True
    reserved = db.rpc("clipforge_reserve_upload", owner, project)
    expiry = datetime.now(timezone.utc) + timedelta(hours=2, seconds=30)
    denied = db.execute(
        f"select public.clipforge_finalize_upload({literal(foreign)},{literal(project)},{literal(expiry.isoformat())});",
        check=False,
    )
    assert denied.returncode and "not_found" in denied.stderr
    finalized = db.rpc("clipforge_finalize_upload", owner, project, expiry.isoformat())
    deadline = datetime.fromisoformat(finalized["upload_access_until"])
    assert deadline >= expiry + timedelta(minutes=5)
    assert deadline > datetime.fromisoformat(reserved["upload_access_until"])
    operation = db.rpc("clipforge_request_deletion", owner, project)
    assert datetime.fromisoformat(operation["purge_after"]) >= deadline
    blocked = db.execute(
        f"select public.clipforge_finalize_upload({literal(owner)},{literal(project)},{literal(expiry.isoformat())});",
        check=False,
    )
    assert blocked.returncode and "project_deleting" in blocked.stderr
    ready = db.ready_project(owner)
    blocked = db.execute(
        f"select public.clipforge_finalize_upload({literal(owner)},{literal(ready)},{literal(expiry.isoformat())});",
        check=False,
    )
    assert blocked.returncode and "not_ready" in blocked.stderr


def test_concurrent_deletion_and_post_mint_finalizer_linearize_on_project_lock(db, owners):
    owner, _ = owners
    for _ in range(3):
        project = db.rpc("clipforge_create_project", owner, "Racing signer", "source.mp4")["id"]
        db.rpc("clipforge_reserve_upload", owner, project)
        expiry = datetime.now(timezone.utc) + timedelta(hours=2, seconds=30)
        calls = [
            f"select public.clipforge_request_deletion({literal(owner)},{literal(project)});",
            f"select public.clipforge_finalize_upload({literal(owner)},{literal(project)},{literal(expiry.isoformat())});",
        ]
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(lambda query: db.execute(query, check=False), calls))
        assert results[0].returncode == 0
        receipt = db.rpc("clipforge_get_deletion", owner, project)
        if results[1].returncode == 0:
            assert datetime.fromisoformat(receipt["purge_after"]) >= expiry + timedelta(minutes=5)
        else:
            assert "project_deleting" in results[1].stderr
        assert db.execute(
            f"select status from public.clipforge_projects where id={literal(project)};"
        ).stdout.strip() == "deleting"


def test_finalizer_database_failure_rolls_back_and_bad_expiry_cannot_extend_grant(db, owners):
    owner, _ = owners
    project = db.rpc("clipforge_create_project", owner, "Signer rollback", "source.mp4")["id"]
    reserved = db.rpc("clipforge_reserve_upload", owner, project)
    expiry = datetime.now(timezone.utc) + timedelta(hours=2, seconds=30)
    db.execute("""
        create function clipforge_test_fail_finalization() returns trigger language plpgsql as $$
        begin
            if new.upload_access_until is distinct from old.upload_access_until then
                raise exception 'controlled_finalize_failure';
            end if;
            return new;
        end $$;
        create trigger clipforge_test_fail_finalization before update on public.clipforge_projects
            for each row execute function clipforge_test_fail_finalization();
    """)
    try:
        failed = db.execute(
            f"select public.clipforge_finalize_upload({literal(owner)},{literal(project)},{literal(expiry.isoformat())});",
            check=False,
        )
        assert failed.returncode and "controlled_finalize_failure" in failed.stderr
    finally:
        db.execute(
            "drop trigger clipforge_test_fail_finalization on public.clipforge_projects;"
            "drop function clipforge_test_fail_finalization();"
        )
    stored = db.execute("select to_jsonb(p) from public.clipforge_projects p;").stdout.strip()
    assert json.loads(stored)["upload_access_until"] == reserved["upload_access_until"]
    for invalid in (None, (datetime.now(timezone.utc) - timedelta(minutes=1)).isoformat(),
                    (datetime.now(timezone.utc) + timedelta(hours=3)).isoformat()):
        failed = db.execute(
            f"select public.clipforge_finalize_upload({literal(owner)},{literal(project)},{literal(invalid)});",
            check=False,
        )
        assert failed.returncode and "invalid_job" in failed.stderr
