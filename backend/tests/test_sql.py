"""Actual migration/RPC tests on an isolated, network-disabled local PostgreSQL."""

import json
import shutil
import subprocess
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from pathlib import Path
from uuid import uuid4

import pytest


def literal(value):
    if value is None:
        return "null"
    return "'" + str(value).replace("'", "''") + "'"


def json_literal(value):
    return literal(json.dumps(value)) + "::jsonb"


class Database:
    def __init__(self, container):
        self.container = container

    def execute(self, query, *, check=True):
        result = subprocess.run([
            "docker", "exec", "-i", self.container, "psql", "-U", "postgres",
            "-At", "-v", "ON_ERROR_STOP=1",
        ], input=query, text=True, capture_output=True, timeout=30)
        if check and result.returncode:
            pytest.fail(result.stderr)
        return result

    def rpc(self, name, *args):
        encoded = [json_literal(a) if isinstance(a, (dict, list)) else
                   ("true" if a else "false") if isinstance(a, bool) else
                   str(a) if isinstance(a, int) else literal(a) for a in args]
        output = self.execute(f"select public.{name}({','.join(encoded)});").stdout.strip()
        if output in {"t", "f"}:
            return output == "t"
        return json.loads(output) if output and output != "null" else None

    def ready_project(self, owner):
        project = self.rpc("clipforge_create_project", owner, "Test", "source.mp4")
        self.execute(
            f"update public.clipforge_projects set status='ready',duration_ms=1000,"
            f"transcript='{{\"segments\":[],\"words\":[]}}' where id={literal(project['id'])};"
        )
        return project["id"]


@contextmanager
def isolated_database(migration_names=("001_clipforge.sql", "002_project_deletion.sql", "003_immediate_deletion_cleanup.sql")):
    if not shutil.which("docker"):
        pytest.skip("Local Docker is required for isolated SQL integration tests")
    name = "clipforge-sql-test-" + uuid4().hex[:12]
    result = subprocess.run([
        "docker", "run", "--detach", "--rm", "--pull", "never", "--network", "none",
        "--name", name, "--tmpfs", "/var/lib/postgresql/data",
        "-e", "POSTGRES_PASSWORD=local-test-only", "postgres:16",
    ], capture_output=True, text=True, timeout=30)
    if result.returncode:
        pytest.fail("Could not start isolated PostgreSQL: " + result.stderr)
    db = Database(name)
    try:
        for _ in range(60):
            ready = subprocess.run(
                ["docker", "exec", name, "pg_isready", "-h", "127.0.0.1", "-U", "postgres"],
                capture_output=True, timeout=5,
            )
            if ready.returncode == 0:
                break
            time.sleep(0.25)
        else:
            pytest.fail("Local PostgreSQL did not become ready")
        db.execute("""
            create role anon nologin;
            create role authenticated nologin;
            create role service_role nologin bypassrls;
            grant usage on schema public to anon, authenticated, service_role;
            create schema auth;
            create table auth.users(id uuid primary key);
            create function auth.uid() returns uuid language sql as
                $$ select nullif(current_setting('request.jwt.claim.sub', true),'')::uuid $$;
            grant usage on schema auth to authenticated, service_role;
            grant execute on function auth.uid() to authenticated, service_role;
            create schema storage;
            create table storage.buckets(
                id text primary key, name text, public boolean,
                file_size_limit bigint, allowed_mime_types text[]
            );
        """)
        migrations = Path(__file__).resolve().parents[2] / "supabase" / "migrations"
        for filename in migration_names:
            db.execute((migrations / filename).read_text(encoding="utf-8"))
        yield db
    finally:
        subprocess.run(["docker", "stop", "--time", "1", name], capture_output=True, timeout=15)


@pytest.fixture(scope="session")
def database():
    with isolated_database() as instance:
        yield instance


@pytest.fixture
def db(database):
    database.execute("truncate public.clipforge_jobs, public.clipforge_projects, public.clipforge_versions, auth.users cascade;")
    return database


@pytest.fixture
def owners(db):
    first, second = str(uuid4()), str(uuid4())
    db.execute(f"insert into auth.users values({literal(first)}),({literal(second)});")
    return first, second


def test_migration_health_and_rls_no_browser_mutations(db, owners):
    owner, other = owners
    project = db.ready_project(owner)
    assert db.rpc("clipforge_health") == {"ready": True}
    result = db.execute(
        f"set role authenticated; set request.jwt.claim.sub = {literal(other)};"
        "select count(*) from public.clipforge_projects;"
    )
    assert result.stdout.strip().splitlines()[-1] == "0"
    result = db.execute(
        f"set role authenticated; set request.jwt.claim.sub = {literal(owner)};"
        "select count(*) from public.clipforge_projects;"
    )
    assert result.stdout.strip().splitlines()[-1] == "1"
    denied = db.execute(
        f"set role authenticated; select public.clipforge_create_project({literal(owner)},'x','x.mp4');",
        check=False,
    )
    assert denied.returncode and "permission denied" in denied.stderr
    denied = db.execute(
        f"set role authenticated; update public.clipforge_projects set name='x' where id={literal(project)};",
        check=False,
    )
    assert denied.returncode and "permission denied" in denied.stderr


def test_save_expected_latest_idempotency_history_and_immutability(db, owners):
    owner, other = owners
    project = db.ready_project(owner)
    removals = [{"start_ms": 200, "end_ms": 400}]
    first = db.rpc("clipforge_save_version", owner, project, "first", None, None, removals)
    repeat = db.rpc("clipforge_save_version", owner, project, "first", None, None, removals)
    assert first["id"] == repeat["id"]
    conflict = db.execute(
        f"select public.clipforge_save_version({literal(owner)},{literal(project)},'conflict',null,null,'[]');",
        check=False,
    )
    assert conflict.returncode and "save_conflict" in conflict.stderr
    collision = db.execute(
        f"select public.clipforge_save_version({literal(owner)},{literal(project)},'first',null,null,'[]');",
        check=False,
    )
    assert collision.returncode and "idempotency_conflict" in collision.stderr
    second = db.rpc("clipforge_save_version", owner, project, "second", first["id"], first["id"], [])
    third = db.rpc("clipforge_save_version", owner, project, "third", first["id"], second["id"], removals)
    assert third["base_version_id"] == first["id"]
    assert db.rpc("clipforge_save_version", owner, project, "first", None, None, removals)["id"] == first["id"]
    unauthorized = db.execute(
        f"select public.clipforge_save_version({literal(other)},{literal(project)},'other',null,null,'[]');",
        check=False,
    )
    assert unauthorized.returncode and "not_found" in unauthorized.stderr
    immutable = db.execute(
        f"update public.clipforge_versions set removals='[]' where id={literal(first['id'])};", check=False,
    )
    assert immutable.returncode and "immutable_version" in immutable.stderr


def test_atomic_claim_global_one_lease_restart_and_stale_publication(db, owners):
    owner, _ = owners
    project = db.rpc("clipforge_create_project", owner, "Test", "source.mp4")["id"]
    queued = db.rpc("clipforge_enqueue", owner, project, "transcribe", "upload", {})
    assert db.rpc("clipforge_enqueue", owner, project, "transcribe", "upload", {})["id"] == queued["id"]
    with ThreadPoolExecutor(max_workers=2) as executor:
        claims = list(executor.map(lambda _: db.rpc("clipforge_claim", 30), range(2)))
    assert sum(c is not None for c in claims) == 1
    first = next(c for c in claims if c)
    assert first["attempts"] == 1
    assert db.rpc("clipforge_renew", first["id"], first["active_token"], 30) is True
    db.execute(
        f"update public.clipforge_jobs set lease_until=clock_timestamp()-interval '1 second'"
        f" where id={literal(first['id'])};"
    )
    assert db.rpc("clipforge_renew", first["id"], first["active_token"], 30) is False
    assert db.rpc("clipforge_claim", 30) is None
    db.execute(f"update public.clipforge_jobs set available_at=clock_timestamp() where id={literal(first['id'])};")
    second = db.rpc("clipforge_claim", 30)
    assert second["id"] == first["id"] and second["active_token"] != first["active_token"]
    assert second["attempts"] == 2
    assert db.rpc("clipforge_finish", first["id"], first["active_token"], {}, None, False, None, 1000, {"segments": []}) is False
    assert db.rpc("clipforge_finish", second["id"], second["active_token"], {}, None, False, None, 1000, {"segments": [], "words": []}) is True
    status = db.execute(f"select status from public.clipforge_projects where id={literal(project)};").stdout.strip()
    assert status == "ready"


def test_transient_retries_bounded_and_terminal_project_failure(db, owners):
    owner, _ = owners
    project = db.rpc("clipforge_create_project", owner, "Test", "source.mp4")["id"]
    db.rpc("clipforge_enqueue", owner, project, "transcribe", "upload", {})
    for attempt in range(1, 4):
        job = db.rpc("clipforge_claim", 30)
        assert job["attempts"] == attempt
        assert db.rpc("clipforge_finish", job["id"], job["active_token"], None,
                      {"code": "provider_unavailable", "message": "retry"}, True, None, None, None) is True
        db.execute(f"update public.clipforge_jobs set available_at=clock_timestamp() where id={literal(job['id'])};")
    assert db.rpc("clipforge_claim", 30) is None
    result = db.execute(f"select status from public.clipforge_jobs where id={literal(job['id'])};").stdout.strip()
    assert result == "failed"
    assert db.execute(f"select status from public.clipforge_projects where id={literal(project)};").stdout.strip() == "failed"


def test_export_snapshot_and_active_attempt_output_publication(db, owners):
    owner, _ = owners
    project = db.ready_project(owner)
    first = db.rpc("clipforge_save_version", owner, project, "first", None, None, [{"start_ms": 100, "end_ms": 200}])
    export = db.rpc("clipforge_enqueue", owner, project, "export", "export-1", {"version_id": first["id"]})
    db.rpc("clipforge_save_version", owner, project, "second", first["id"], first["id"], [])
    assert export["snapshot"]["removals"] == first["removals"]
    assert export["snapshot"]["version_id"] == first["id"]
    claimed = db.rpc("clipforge_claim", 30)
    bad = db.execute(
        f"select public.clipforge_finish({literal(claimed['id'])},{literal(claimed['active_token'])},"
        f"{json_literal({'version_id': first['id']})},null,false,'overwrite/source.mp4',null,null);",
        check=False,
    )
    assert bad.returncode and "invalid_job" in bad.stderr
    key = f"{owner}/{project}/exports/{claimed['id']}/{claimed['active_token']}.mp4"
    assert db.rpc("clipforge_finish", claimed["id"], claimed["active_token"],
                  {"version_id": first["id"]}, None, False, key, None, None) is True


def test_owner_queue_guardrail_and_invalid_range(db, owners):
    owner, other = owners
    project = db.ready_project(owner)
    for index in range(4):
        db.rpc("clipforge_enqueue", owner, project, "suggest", f"suggest-{index}", {})
    full = db.execute(
        f"select public.clipforge_enqueue({literal(owner)},{literal(project)},'suggest','fifth','{{}}');",
        check=False,
    )
    assert full.returncode and "queue_full" in full.stderr
    unauthorized = db.execute(
        f"select public.clipforge_enqueue({literal(other)},{literal(project)},'suggest','other','{{}}');",
        check=False,
    )
    assert unauthorized.returncode and "not_found" in unauthorized.stderr
    all_cut = db.execute(
        f"select public.clipforge_save_version({literal(owner)},{literal(project)},'all',null,null,"
        "'[{\"start_ms\":0,\"end_ms\":1000}]');", check=False,
    )
    assert all_cut.returncode and "empty_output" in all_cut.stderr


def test_concurrent_saves_have_one_winner(db, owners):
    owner, _ = owners
    project = db.ready_project(owner)

    def save(index):
        return db.execute(
            f"select public.clipforge_save_version({literal(owner)},{literal(project)},"
            f"'save-{index}',null,null,'[]');", check=False,
        )

    with ThreadPoolExecutor(max_workers=2) as executor:
        results = list(executor.map(save, range(2)))
    assert sum(result.returncode == 0 for result in results) == 1
    assert any("save_conflict" in result.stderr for result in results)
    assert db.execute("select count(*) from public.clipforge_versions;").stdout.strip() == "1"


def test_crashed_attempts_expire_to_terminal_failure(db, owners):
    owner, _ = owners
    project = db.rpc("clipforge_create_project", owner, "Test", "source.mp4")["id"]
    db.rpc("clipforge_enqueue", owner, project, "transcribe", "upload", {})
    for attempt in range(1, 4):
        current = db.rpc("clipforge_claim", 30)
        assert current["attempts"] == attempt
        db.execute(
            f"update public.clipforge_jobs set lease_until=clock_timestamp()-interval '1 second'"
            f" where id={literal(current['id'])};"
        )
        assert db.rpc("clipforge_claim", 30) is None
        db.execute(
            f"update public.clipforge_jobs set available_at=clock_timestamp() where id={literal(current['id'])};"
        )
    assert db.rpc("clipforge_claim", 30) is None
    assert db.execute("select error->>'code' from public.clipforge_jobs;").stdout.strip() == "attempts_exhausted"
    assert db.execute("select status from public.clipforge_projects;").stdout.strip() == "failed"


def test_failed_source_retry_requires_new_job_key_and_preserves_upload(db, owners):
    owner, _ = owners
    project = db.rpc("clipforge_create_project", owner, "Retry", "source.mp4")
    first = db.rpc("clipforge_enqueue", owner, project["id"], "transcribe", "upload-first", {})
    claimed = db.rpc("clipforge_claim", 30)
    assert db.rpc(
        "clipforge_finish", claimed["id"], claimed["active_token"], None,
        {"code": "unsupported_media", "message": "Validation failed."},
        False, None, None, None,
    ) is True
    repeated = db.rpc("clipforge_enqueue", owner, project["id"], "transcribe", "upload-first", {})
    assert repeated["id"] == first["id"] and repeated["status"] == "failed"
    retried = db.rpc("clipforge_enqueue", owner, project["id"], "transcribe", "upload-retry", {})
    assert retried["id"] != first["id"] and retried["status"] == "queued"
    assert retried["snapshot"]["source_key"] == project["source_key"]
    assert db.execute(
        f"select source_key from public.clipforge_projects where id={literal(project['id'])};"
    ).stdout.strip() == project["source_key"]
    assert db.execute(
        f"select status from public.clipforge_projects where id={literal(project['id'])};"
    ).stdout.strip() == "processing"
