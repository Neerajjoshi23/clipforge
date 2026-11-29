from uuid import UUID

from fastapi import APIRouter

from ...core.errors import AppError
from ...domain.models import SaveVersion, Version
from ...domain.timeline import normalize
from ..dependencies import Key, Owner, Repo


router = APIRouter()


@router.get("/projects/{project_id}/versions", response_model=list[Version])
def versions(project_id: UUID, repo: Repo, user: Owner):
    repo.project(user, project_id)
    return repo.rows("clipforge_versions", {
        "project_id": f"eq.{project_id}", "owner_id": f"eq.{user}",
        "select": "*", "order": "created_at.desc,id.desc",
    })


@router.post("/projects/{project_id}/versions", response_model=Version)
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
