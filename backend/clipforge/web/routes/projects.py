from uuid import UUID

from fastapi import APIRouter, Response

from ...core.errors import AppError
from ...domain.models import CreateProject, DeletionStatus, Job, Project
from ..dependencies import Key, Owner, Repo
from .jobs import enqueue


router = APIRouter()


@router.get("/projects", response_model=list[Project])
def projects(repo: Repo, user: Owner):
    return repo.rows("clipforge_projects", {
        "owner_id": f"eq.{user}", "select": "*", "order": "created_at.desc",
    })


@router.post("/projects", response_model=Project)
def create_project(body: CreateProject, repo: Repo, user: Owner):
    return repo.rpc("clipforge_create_project", {
        "p_owner": user, "p_name": body.name, "p_filename": body.filename,
    })


@router.get("/projects/{project_id}", response_model=Project)
def project(project_id: UUID, repo: Repo, user: Owner):
    return repo.project(user, project_id, allow_deleting=True)


def deletion_status(operation: dict) -> DeletionStatus:
    state = operation["status"]
    phase = operation.get("phase")
    if phase is not None and (
        not isinstance(phase, str)
        or phase not in {"queued", "initial_cleanup", "waiting_for_expiry", "final_cleanup", "complete"}
    ):
        raise AppError("deletion_cleanup_failed", "Deletion phase could not be confirmed.", 503)
    if phase == "complete" and state != "deleted":
        raise AppError("deletion_cleanup_failed", "Deletion completion could not be confirmed.", 503)
    if state == "deleted" and operation["project_removed"] and operation.get("error") is None:
        if phase not in {None, "complete"}:
            raise AppError("deletion_cleanup_failed", "Deletion completion could not be confirmed.", 503)
        return DeletionStatus(
            status="deleted",
            message="Project storage was verified empty and database removal completed. Late-upload reconciliation remains active.",
            purge_after=None, error=None, phase=phase,
        )
    if state == "failed":
        return DeletionStatus(
            status="failed", message="Cleanup failed. The project remains deleting; retry deletion.",
            purge_after=operation["purge_after"], error=operation["error"], phase=phase,
        )
    if state in {"pending", "running"}:
        messages = {
            "queued": "Removed from active editing. Current-file cleanup is queued for the worker now.",
            "initial_cleanup": "The worker is removing current files. Final verification remains pending.",
            "waiting_for_expiry": "The first cleanup pass completed. Waiting for outstanding uploads before final verification.",
            "final_cleanup": "The worker is verifying post-expiry storage removal. Final completion remains pending.",
        }
        return DeletionStatus(
            status="pending",
            message=messages.get(phase, "Project is fenced. Cleanup and final verification remain pending."),
            purge_after=operation["purge_after"], error=operation["error"], phase=phase,
        )
    raise AppError("deletion_cleanup_failed", "Deletion status could not be confirmed.", 503)


@router.delete(
    "/projects/{project_id}", response_model=DeletionStatus,
    responses={202: {"model": DeletionStatus, "description": "Current-file cleanup queued; safe final verification pending"}},
)
def delete_project(project_id: UUID, repo: Repo, user: Owner, response: Response):
    operation = repo.rpc("clipforge_request_deletion", {
        "p_owner": user, "p_project": str(project_id),
    })
    status = deletion_status(operation)
    if status.error is not None or status.status == "failed":
        raise AppError(
            "deletion_cleanup_failed",
            "Previous cleanup failed; a retry is scheduled. Poll deletion status for progress.", 503,
        )
    response.status_code = 200 if status.status == "deleted" else 202
    return status


@router.get("/projects/{project_id}/deletion", response_model=DeletionStatus)
def get_deletion(project_id: UUID, repo: Repo, user: Owner):
    return deletion_status(repo.rpc("clipforge_get_deletion", {
        "p_owner": user, "p_project": str(project_id),
    }))


@router.post("/projects/{project_id}/upload-access")
def upload_access(project_id: UUID, repo: Repo, user: Owner):
    row = repo.project(user, project_id)
    if row["status"] != "uploading":
        raise AppError("source_immutable", "This source cannot be uploaded again.", 409)
    return repo.upload_access(row)


@router.post("/projects/{project_id}/upload-complete", response_model=Job, response_model_exclude_unset=True, status_code=202)
def upload_complete(project_id: UUID, repo: Repo, user: Owner, key: Key):
    return enqueue(project_id, "transcribe", {}, repo, user, key)


@router.get("/projects/{project_id}/source-access")
def source_access(project_id: UUID, repo: Repo, user: Owner):
    row = repo.project(user, project_id)
    if row["status"] != "ready":
        raise AppError("not_ready", "The source is not ready.", 409)
    return repo.download_access(row["source_key"])


