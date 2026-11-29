import logging
import signal
import threading
from pathlib import Path
from tempfile import TemporaryDirectory
from time import monotonic
from uuid import UUID

from .core.errors import AppError
from .core.settings import Settings, get_settings
from .domain.models import Range, Transcript
from .integrations.providers import suggest, transcribe
from .integrations.repository import Repository
from .services.media import export_video, extract_audio, inspect
from .services.storage_cleanup import purge_project_objects


logger = logging.getLogger(__name__)


class Lease:
    def __init__(self, job: dict, settings: Settings, *, renewal_rpc: str = "clipforge_renew"):
        self.job = job
        self.settings = settings
        self.renewal_rpc = renewal_rpc
        self.stop_event = threading.Event()
        self.lost = threading.Event()
        self.thread = threading.Thread(target=self._renew, daemon=True)
        self.deadline = monotonic() + 1200

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *_):
        self.stop_event.set()
        self.thread.join(timeout=35)

    def _renew(self):
        repo = Repository(self.settings)
        try:
            while not self.stop_event.wait(self.settings.job_lease_seconds / 3):
                if monotonic() >= self.deadline:
                    logger.warning("Job attempt exceeded its 20-minute deadline")
                    self.lost.set()
                    return
                try:
                    active = repo.rpc(self.renewal_rpc, {
                        "p_job": self.job["id"], "p_token": self.job["active_token"],
                        "p_seconds": self.settings.job_lease_seconds,
                    })
                    if active is not True:
                        self.lost.set()
                        return
                except AppError as exc:
                    logger.warning("Lease renewal failed (%s)", exc.code)
                    self.lost.set()
                    return
                except Exception as exc:
                    logger.error("Lease renewal failed unexpectedly (%s)", type(exc).__name__)
                    self.lost.set()
                    return
        finally:
            repo.close()

    def check(self):
        if monotonic() >= self.deadline:
            raise AppError("job_timeout", "The job attempt exceeded its 20-minute deadline.")
        if self.lost.is_set():
            raise AppError("lease_lost", "This worker no longer owns the job attempt.", 409)


def stage(repo: Repository, job: dict, lease: Lease, name: str) -> None:
    lease.check()
    if repo.rpc("clipforge_stage", {
        "p_job": job["id"], "p_token": job["active_token"], "p_stage": name,
    }) is not True:
        raise AppError("lease_lost", "This worker no longer owns the job attempt.", 409)


def finish(repo: Repository, job: dict, **kwargs) -> bool:
    return repo.rpc("clipforge_finish", {
        "p_job": job["id"], "p_token": job["active_token"],
        "p_result": kwargs.get("result"), "p_error": kwargs.get("error"),
        "p_transient": kwargs.get("transient", False),
        "p_output_key": kwargs.get("output_key"),
        "p_duration": kwargs.get("duration_ms"), "p_transcript": kwargs.get("transcript"),
    }) is True


def process_job(repo: Repository, job: dict, settings: Settings, lease: Lease) -> bool:
    snapshot = job["snapshot"]
    # Re-check ownership, including for privileged worker requests.
    project = repo.project(job["owner_id"], job["project_id"])
    if snapshot["source_key"] != project["source_key"]:
        raise AppError("source_changed", "The job source differs from its project.", 409)
    if job["type"] == "suggest":
        stage(repo, job, lease, "suggesting")
        suggestions = suggest(
            Transcript.model_validate(snapshot["transcript"]), snapshot["duration_ms"], settings
        )
        lease.check()
        return finish(repo, job, result={"suggestions": [s.model_dump() for s in suggestions]})
    with TemporaryDirectory(prefix="clipforge-") as temp:
        directory = Path(temp)
        source = directory / "source.mp4"
        stage(repo, job, lease, "downloading")
        repo.download(snapshot["source_key"], source)
        stage(repo, job, lease, "validating")
        if job["type"] == "transcribe":
            metadata = inspect(source)
            audio = directory / "audio.wav"
            stage(repo, job, lease, "extracting_audio")
            extract_audio(source, audio)
            stage(repo, job, lease, "transcribing")
            transcript = transcribe(audio, metadata.duration_ms, settings)
            lease.check()
            return finish(
                repo, job, duration_ms=metadata.duration_ms,
                transcript=transcript.model_dump(), result={},
            )
        if job["type"] != "export":
            raise AppError("invalid_job", "Unknown job operation.")
        output = directory / "export.mp4"
        stage(repo, job, lease, "rendering")
        export_video(
            source, output, [Range.model_validate(r) for r in snapshot["removals"]],
            snapshot["duration_ms"],
        )
        stage(repo, job, lease, "publishing")
        key = f"{job['owner_id']}/{job['project_id']}/exports/{job['id']}/{job['active_token']}.mp4"
        repo.upload(key, output)
        lease.check()
        published = finish(
            repo, job, output_key=key, result={"version_id": snapshot["version_id"]},
        )
        if not published:
            # A definitive false means the active-token transaction refused publication.
            repo.discard_output(key)
        return published


def run_once(repo: Repository, settings: Settings) -> bool:
    job = repo.rpc("clipforge_claim", {"p_seconds": settings.job_lease_seconds})
    if job is None:
        return False
    with Lease(job, settings) as lease:
        try:
            published = process_job(repo, job, settings, lease)
            if not published:
                logger.warning("Stale attempt publication rejected for job %s", job["id"])
        except AppError as exc:
            logger.warning("Job %s failed (%s)", job["id"], exc.code)
            if exc.code != "lease_lost":
                finish(repo, job, error=exc.detail(), transient=exc.transient)
        except Exception as exc:
            logger.error("Unexpected worker failure for job %s (%s)", job["id"], type(exc).__name__)
            finish(repo, job, error={
                "code": "worker_error", "message": "The worker could not complete this job.",
            })
    return True


def deletion_finish(repo: Repository, operation: dict, *, removed: int = 0, error: AppError | None = None) -> bool:
    return repo.rpc("clipforge_deletion_finish", {
        "p_job": operation["id"], "p_token": operation["active_token"],
        "p_removed": removed, "p_error": error.detail() if error else None,
        "p_transient": error.transient if error else False,
    }) is True


def run_deletion_once(repo: Repository, settings: Settings) -> bool:
    operation = repo.rpc("clipforge_deletion_claim", {"p_seconds": settings.job_lease_seconds})
    if operation is None:
        return False
    with Lease(operation, settings, renewal_rpc="clipforge_deletion_renew") as lease:
        def check_active():
            lease.check()
            scope = repo.rpc("clipforge_deletion_scope", {
                "p_job": operation["id"], "p_token": operation["active_token"],
            })
            if scope is None:
                raise AppError("lease_lost", "The deletion attempt no longer owns its lease.", 409)
            if (
                scope["owner_id"] != operation["owner_id"] or scope["project_id"] != operation["project_id"]
                or scope.get("phase") != operation.get("phase")
            ):
                raise AppError("deletion_cleanup_failed", "The deletion scope could not be confirmed.", 503)

        try:
            if operation.get("phase") not in {"initial_cleanup", "final_cleanup"}:
                raise AppError("deletion_cleanup_failed", "The deletion phase could not be confirmed.", 503)
            check_active()
            removed = purge_project_objects(
                repo, UUID(operation["owner_id"]), UUID(operation["project_id"]), check_active
            )
            check_active()
            if not deletion_finish(repo, operation, removed=removed):
                logger.warning("Stale deletion finalization rejected")
        except AppError as exc:
            logger.warning("Deletion attempt failed (%s)", exc.code)
            if exc.code != "lease_lost":
                error = AppError(
                    "deletion_cleanup_failed", "Cleanup failed; project stays deleting and retry is available.",
                    503, transient=exc.transient,
                )
                deletion_finish(repo, operation, error=error)
        except Exception as exc:
            logger.error("Unexpected deletion failure (%s)", type(exc).__name__)
            deletion_finish(repo, operation, error=AppError(
                "deletion_cleanup_failed", "The deletion worker could not complete cleanup.", 503,
            ))
    return True


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    # HTTP request URLs can include signed access tokens; do not log request URLs.
    logging.getLogger("httpx").setLevel(logging.WARNING)
    settings = get_settings()
    if settings.missing(providers=True):
        raise SystemExit("Worker setup required: " + ", ".join(settings.missing(providers=True)))
    stopping = threading.Event()
    signal.signal(signal.SIGINT, lambda *_: stopping.set())
    signal.signal(signal.SIGTERM, lambda *_: stopping.set())
    repo = Repository(settings)
    try:
        repo.require_deletion_schema()
        while not stopping.is_set():
            try:
                if not run_deletion_once(repo, settings) and not run_once(repo, settings):
                    stopping.wait(settings.worker_poll_seconds)
            except AppError as exc:
                logger.error("Worker queue unavailable (%s): %s", exc.code, exc.message)
                stopping.wait(max(settings.worker_poll_seconds, 5))
    except AppError as exc:
        logger.error("Worker setup unavailable (%s): %s", exc.code, exc.message)
        raise SystemExit(1) from None
    finally:
        repo.close()


if __name__ == "__main__":
    main()
