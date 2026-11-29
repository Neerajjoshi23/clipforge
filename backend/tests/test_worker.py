from unittest.mock import Mock
from uuid import uuid4

import pytest

from clipforge.core.errors import AppError
from clipforge.core.settings import Settings
from clipforge.worker import Lease, process_job, run_deletion_once, run_once, stage


def job():
    return {
        "id": "job", "project_id": "project", "owner_id": "owner", "active_token": "attempt",
        "type": "suggest", "snapshot": {
            "source_key": "owner/project/source.mp4", "duration_ms": 1000,
            "transcript": {"segments": [], "words": []},
        },
    }


def test_worker_rechecks_owner_and_snapshot_before_provider():
    repo = Mock()
    repo.project.return_value = {"source_key": "changed"}
    lease = Mock()
    with pytest.raises(AppError) as error:
        process_job(repo, job(), Settings(_env_file=None), lease)
    repo.project.assert_called_once_with("owner", "project")
    assert error.value.code == "source_changed"
    repo.rpc.assert_not_called()


def test_stage_rejects_stale_attempt():
    repo = Mock()
    repo.rpc.return_value = False
    with pytest.raises(AppError) as error:
        stage(repo, job(), Mock(), "suggesting")
    assert error.value.code == "lease_lost"


def test_lost_lease_prevents_processing_publication():
    lease = Lease(job(), Settings(_env_file=None))
    lease.lost.set()
    with pytest.raises(AppError) as error:
        lease.check()
    assert error.value.code == "lease_lost"


def test_worker_persists_transient_failure_not_request_background_task(monkeypatch):
    repo = Mock()
    repo.rpc.side_effect = [job(), True]
    monkeypatch.setattr(Lease, "__enter__", lambda self: self)
    monkeypatch.setattr(Lease, "__exit__", lambda *_: None)

    def unavailable(*_):
        raise AppError("provider_unavailable", "Temporary failure.", 503, transient=True)

    monkeypatch.setattr("clipforge.worker.process_job", unavailable)
    assert run_once(repo, Settings(_env_file=None))
    args = repo.rpc.call_args.args
    assert args[0] == "clipforge_finish"
    assert args[1]["p_token"] == "attempt" and args[1]["p_transient"] is True


def test_export_stale_publication_discards_only_attempt_output_and_cleans_temp(monkeypatch):
    repo = Mock()
    repo.project.return_value = {"source_key": "owner/project/source.mp4"}
    repo.rpc.side_effect = [True, True, True, True, False]
    current = job()
    current["type"] = "export"
    current["snapshot"].update({"version_id": "saved-version", "removals": []})
    monkeypatch.setattr("clipforge.worker.export_video", Mock())
    assert process_job(repo, current, Settings(_env_file=None), Mock()) is False
    repo.discard_output.assert_called_once_with("owner/project/exports/job/attempt.mp4")
    output_path = repo.upload.call_args.args[1]
    assert not output_path.parent.exists()


def test_attempt_deadline_stops_publication():
    lease = Lease(job(), Settings(_env_file=None))
    lease.deadline = 0
    with pytest.raises(AppError) as error:
        lease.check()
    assert error.value.code == "job_timeout"


@pytest.fixture
def deletion_worker(monkeypatch):
    operation = {key: str(uuid4()) for key in ("id", "owner_id", "project_id", "active_token")}
    operation["phase"] = "initial_cleanup"
    repo = Mock()

    def rpc(name, _):
        if name in {"clipforge_deletion_claim", "clipforge_deletion_scope"}:
            return operation
        assert name == "clipforge_deletion_finish"
        return True

    repo.rpc.side_effect = rpc
    monkeypatch.setattr(Lease, "__enter__", lambda self: self)
    monkeypatch.setattr(Lease, "__exit__", lambda *_: None)
    return repo, operation


def test_deletion_worker_confirms_owner_scope_and_active_token_before_cleanup(deletion_worker, monkeypatch):
    repo, operation = deletion_worker

    def purge(actual, owner, project, check):
        assert actual is repo and str(owner) == operation["owner_id"] and str(project) == operation["project_id"]
        check()
        return 4

    monkeypatch.setattr("clipforge.worker.purge_project_objects", purge)
    assert run_deletion_once(repo, Settings(_env_file=None))
    name, params = repo.rpc.call_args.args
    assert name == "clipforge_deletion_finish"
    assert params["p_token"] == operation["active_token"] and params["p_removed"] == 4 and params["p_error"] is None


@pytest.mark.parametrize("scope", [None, {"owner_id": "other-owner", "project_id": "other-project"}])
def test_deletion_lost_or_cross_owner_scope_cannot_reach_storage(deletion_worker, monkeypatch, scope):
    repo, operation = deletion_worker
    repo.rpc.side_effect = lambda name, _: operation if name == "clipforge_deletion_claim" else (
        scope if name == "clipforge_deletion_scope" else True
    )
    purge = Mock()
    monkeypatch.setattr("clipforge.worker.purge_project_objects", purge)
    run_deletion_once(repo, Settings(_env_file=None))
    purge.assert_not_called()
    finishes = [call for call in repo.rpc.call_args_list if call.args[0] == "clipforge_deletion_finish"]
    assert len(finishes) == (0 if scope is None else 1)


def test_deletion_storage_failure_is_resumable_safe_and_transient(deletion_worker, monkeypatch):
    repo, _ = deletion_worker
    purge = Mock(side_effect=AppError("upstream_unavailable", "Private details", 503, transient=True))
    monkeypatch.setattr("clipforge.worker.purge_project_objects", purge)
    run_deletion_once(repo, Settings(_env_file=None))
    _, params = repo.rpc.call_args.args
    assert params["p_transient"] is True and params["p_error"]["code"] == "deletion_cleanup_failed"
    assert "Private" not in params["p_error"]["message"]


def test_stale_deletion_after_storage_work_cannot_finalize_database(deletion_worker, monkeypatch):
    repo, operation = deletion_worker
    repo.rpc.side_effect = [operation, operation, None]
    monkeypatch.setattr("clipforge.worker.purge_project_objects", Mock(return_value=1))
    run_deletion_once(repo, Settings(_env_file=None))
    assert all(call.args[0] != "clipforge_deletion_finish" for call in repo.rpc.call_args_list)


def test_unexpected_deletion_error_never_logs_or_persists_private_exception(deletion_worker, monkeypatch, caplog):
    repo, _ = deletion_worker
    monkeypatch.setattr("clipforge.worker.purge_project_objects", Mock(side_effect=RuntimeError("DO-NOT-LOG-THIS")))
    run_deletion_once(repo, Settings(_env_file=None))
    assert "RuntimeError" in caplog.text and "DO-NOT-LOG-THIS" not in caplog.text
    assert "DO-NOT-LOG-THIS" not in str(repo.rpc.call_args)


@pytest.mark.parametrize("phase", ["queued", "waiting_for_expiry", "complete", None])
def test_worker_refuses_unclaimed_deletion_phase_before_storage(deletion_worker, monkeypatch, phase):
    repo, operation = deletion_worker
    operation["phase"] = phase
    purge = Mock()
    monkeypatch.setattr("clipforge.worker.purge_project_objects", purge)
    run_deletion_once(repo, Settings(_env_file=None))
    purge.assert_not_called()
    assert repo.rpc.call_args.args[1]["p_error"]["code"] == "deletion_cleanup_failed"


def test_worker_phase_change_under_same_token_cannot_reach_storage(deletion_worker, monkeypatch):
    repo, operation = deletion_worker
    scope = {**operation, "phase": "final_cleanup"}
    repo.rpc.side_effect = lambda name, _: (
        operation if name == "clipforge_deletion_claim" else scope if name == "clipforge_deletion_scope" else True
    )
    purge = Mock()
    monkeypatch.setattr("clipforge.worker.purge_project_objects", purge)
    run_deletion_once(repo, Settings(_env_file=None))
    purge.assert_not_called()
