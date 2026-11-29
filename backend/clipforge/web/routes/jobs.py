from uuid import UUID

from fastapi import APIRouter

from ...core.errors import AppError
from ...domain.models import ExportVersion, Job
from ...integrations.repository import Repository
from ..dependencies import Key, Owner, Repo


router = APIRouter()


def enqueue(project_id: UUID, kind: str, payload: dict, repo: Repository, user: str, key: str):
    repo.project(user, project_id)
    return repo.rpc("clipforge_enqueue", {
        "p_owner": user, "p_project": str(project_id), "p_type": kind,
        "p_key": key, "p_payload": payload,
    })


@router.post("/projects/{project_id}/suggestions", response_model=Job, response_model_exclude_unset=True, status_code=202)
def suggestions(project_id: UUID, repo: Repo, user: Owner, key: Key):
    return enqueue(project_id, "suggest", {}, repo, user, key)


@router.post("/projects/{project_id}/exports", response_model=Job, response_model_exclude_unset=True, status_code=202)
def export(project_id: UUID, body: ExportVersion, repo: Repo, user: Owner, key: Key):
    return enqueue(project_id, "export", body.model_dump(mode="json"), repo, user, key)


@router.get("/projects/{project_id}/jobs", response_model=list[Job], response_model_exclude_unset=True)
def project_jobs(project_id: UUID, repo: Repo, user: Owner):
    repo.project(user, project_id)
    return repo.rows("clipforge_jobs", {
        "project_id": f"eq.{project_id}", "owner_id": f"eq.{user}",
        "select": "*", "order": "created_at.desc,id.desc", "limit": "100",
    })


@router.get("/jobs/{job_id}", response_model=Job, response_model_exclude_unset=True)
def job(job_id: UUID, repo: Repo, user: Owner):
    return repo.job(user, job_id)


@router.get("/jobs/{job_id}/download-access")
def download(job_id: UUID, repo: Repo, user: Owner):
    row = repo.job(user, job_id)
    if row["type"] != "export" or row["status"] != "succeeded" or not row.get("output_key"):
        raise AppError("not_ready", "The export is not ready for download.", 409)
    return repo.download_access(row["output_key"])
