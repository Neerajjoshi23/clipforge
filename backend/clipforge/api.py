import logging
from contextlib import asynccontextmanager
from typing import Annotated
from uuid import UUID

from fastapi import Depends, FastAPI, Header, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException as StarletteHTTPException

from .errors import AppError
from .models import CreateProject, DeletionStatus, ExportVersion, Job, Project, SaveVersion, Version
from .repository import Repository
from .settings import get_settings
from .timeline import normalize


logger = logging.getLogger(__name__)


@asynccontextmanager
async def lifespan(app: FastAPI):
    app.state.repository = Repository(get_settings())
    yield
    app.state.repository.close()


app = FastAPI(title="ClipForge", lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=get_settings().cors_origins(),
    allow_methods=["GET", "POST", "DELETE"],
    allow_headers=["Authorization", "Content-Type", "Idempotency-Key"],
)


@app.exception_handler(AppError)
async def app_error(_: Request, exc: AppError):
    return JSONResponse(status_code=exc.status, content={"detail": exc.detail()})


@app.exception_handler(RequestValidationError)
async def validation_error(_: Request, exc: RequestValidationError):
    return JSONResponse(
        status_code=422,
        content={"detail": {"code": "invalid_request", "message": "Request fields are invalid."}},
    )


@app.exception_handler(StarletteHTTPException)
async def http_error(_: Request, exc: StarletteHTTPException):
    return JSONResponse(
        status_code=exc.status_code,
        content={"detail": {"code": "http_error", "message": str(exc.detail)}},
    )


@app.middleware("http")
async def safe_internal_errors(request: Request, call_next):
    try:
        return await call_next(request)
    except Exception as exc:
        # Catch before ServerErrorMiddleware can re-raise and log external secret URLs.
        logger.error("Unhandled API failure (%s)", type(exc).__name__)
        return JSONResponse(
            status_code=500,
            content={"detail": {"code": "internal_error", "message": "The operation could not be completed."}},
        )


def repository(request: Request) -> Repository:
    return request.app.state.repository


Repo = Annotated[Repository, Depends(repository)]


def owner(repo: Repo, authorization: Annotated[str | None, Header()] = None) -> str:
    if not authorization or not authorization.startswith("Bearer ") or len(authorization) > 8192:
        raise AppError("unauthorized", "A valid Supabase session is required.", 401)
    token = authorization[7:].strip()
    if not token:
        raise AppError("unauthorized", "A valid Supabase session is required.", 401)
    user = repo.authenticate(token)
    repo.require_deletion_schema()
    return user


Owner = Annotated[str, Depends(owner)]


def idempotency_key(value: Annotated[str | None, Header(alias="Idempotency-Key")] = None) -> str:
    if not value or len(value) > 128 or not value.isascii() or any(ord(c) < 33 for c in value):
        raise AppError("invalid_idempotency_key", "A nonblank Idempotency-Key (up to 128 characters) is required.")
    return value


Key = Annotated[str, Depends(idempotency_key)]


@app.get("/health")
def health(repo: Repo):
    return repo.health()


@app.get("/projects", response_model=list[Project])
def projects(repo: Repo, user: Owner):
    return repo.rows("clipforge_projects", {
        "owner_id": f"eq.{user}", "select": "*", "order": "created_at.desc",
    })


@app.post("/projects", response_model=Project)
def create_project(body: CreateProject, repo: Repo, user: Owner):
    return repo.rpc("clipforge_create_project", {
        "p_owner": user, "p_name": body.name, "p_filename": body.filename,
    })


@app.get("/projects/{project_id}", response_model=Project)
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


@app.delete(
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


@app.get("/projects/{project_id}/deletion", response_model=DeletionStatus)
def get_deletion(project_id: UUID, repo: Repo, user: Owner):
    return deletion_status(repo.rpc("clipforge_get_deletion", {
        "p_owner": user, "p_project": str(project_id),
    }))


@app.post("/projects/{project_id}/upload-access")
def upload_access(project_id: UUID, repo: Repo, user: Owner):
    row = repo.project(user, project_id)
    if row["status"] != "uploading":
        raise AppError("source_immutable", "This source cannot be uploaded again.", 409)
    return repo.upload_access(row)


def enqueue(project_id: UUID, kind: str, payload: dict, repo: Repository, user: str, key: str):
    repo.project(user, project_id)
    return repo.rpc("clipforge_enqueue", {
        "p_owner": user, "p_project": str(project_id), "p_type": kind,
        "p_key": key, "p_payload": payload,
    })


@app.post("/projects/{project_id}/upload-complete", response_model=Job, response_model_exclude_unset=True, status_code=202)
def upload_complete(project_id: UUID, repo: Repo, user: Owner, key: Key):
    return enqueue(project_id, "transcribe", {}, repo, user, key)


@app.get("/projects/{project_id}/source-access")
def source_access(project_id: UUID, repo: Repo, user: Owner):
    row = repo.project(user, project_id)
    if row["status"] != "ready":
        raise AppError("not_ready", "The source is not ready.", 409)
    return repo.download_access(row["source_key"])


@app.post("/projects/{project_id}/suggestions", response_model=Job, response_model_exclude_unset=True, status_code=202)
def suggestions(project_id: UUID, repo: Repo, user: Owner, key: Key):
    return enqueue(project_id, "suggest", {}, repo, user, key)


@app.get("/projects/{project_id}/versions", response_model=list[Version])
def versions(project_id: UUID, repo: Repo, user: Owner):
    repo.project(user, project_id)
    return repo.rows("clipforge_versions", {
        "project_id": f"eq.{project_id}", "owner_id": f"eq.{user}",
        "select": "*", "order": "created_at.desc,id.desc",
    })


@app.post("/projects/{project_id}/versions", response_model=Version)
def save(project_id: UUID, body: SaveVersion, repo: Repo, user: Owner, key: Key):
    row = repo.project(user, project_id)
    if row["status"] != "ready":
        raise AppError("not_ready", "The source is not ready.", 409)
    cuts = normalize(body.removals, row["duration_ms"])
    return repo.rpc("clipforge_save_version", {
        "p_owner": user, "p_project": str(project_id), "p_key": key,
        "p_base": str(body.base_version_id) if body.base_version_id else None,
        "p_expected": str(body.expected_latest_version_id) if body.expected_latest_version_id else None,
        "p_removals": [r.model_dump() for r in cuts],
    })


@app.post("/projects/{project_id}/exports", response_model=Job, response_model_exclude_unset=True, status_code=202)
def export(project_id: UUID, body: ExportVersion, repo: Repo, user: Owner, key: Key):
    return enqueue(project_id, "export", body.model_dump(mode="json"), repo, user, key)


@app.get("/projects/{project_id}/jobs", response_model=list[Job], response_model_exclude_unset=True)
def project_jobs(project_id: UUID, repo: Repo, user: Owner):
    repo.project(user, project_id)
    return repo.rows("clipforge_jobs", {
        "project_id": f"eq.{project_id}", "owner_id": f"eq.{user}",
        "select": "*", "order": "created_at.desc,id.desc", "limit": "100",
    })


@app.get("/jobs/{job_id}", response_model=Job, response_model_exclude_unset=True)
def job(job_id: UUID, repo: Repo, user: Owner):
    return repo.job(user, job_id)


@app.get("/jobs/{job_id}/download-access")
def download(job_id: UUID, repo: Repo, user: Owner):
    row = repo.job(user, job_id)
    if row["type"] != "export" or row["status"] != "succeeded" or not row.get("output_key"):
        raise AppError("not_ready", "The export is not ready for download.", 409)
    return repo.download_access(row["output_key"])
