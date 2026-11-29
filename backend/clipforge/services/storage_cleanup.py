from collections.abc import Callable
from uuid import UUID

from ..core.errors import AppError
from ..integrations.repository import Repository


PAGE_SIZE = 100
MAX_PAGES = 10000
MAX_DEPTH = 16
MAX_PASSES = 10


def project_prefix(owner_id: UUID, project_id: UUID) -> str:
    return f"{UUID(str(owner_id))}/{UUID(str(project_id))}/"


def _collect_objects(
    repo: Repository, root: str, check_active: Callable[[], None]
) -> list[str]:
    folders = [(root.rstrip("/"), 0)]
    objects: set[str] = set()
    visited: set[str] = set()
    pages = 0
    while folders:
        prefix, depth = folders.pop()
        if prefix in visited:
            continue
        visited.add(prefix)
        if depth > MAX_DEPTH:
            raise AppError("deletion_cleanup_failed", "Storage folder depth exceeds the cleanup limit.", 503)
        offset = 0
        while True:
            check_active()
            pages += 1
            if pages > MAX_PAGES:
                raise AppError("deletion_cleanup_failed", "Storage cleanup exceeded its page limit; retry is required.", 503)
            response = repo.request(
                "POST", f"/storage/v1/object/list/{repo.settings.storage_bucket}",
                json={
                    "prefix": prefix, "limit": PAGE_SIZE, "offset": offset,
                    "sortBy": {"column": "name", "order": "asc"},
                },
            )
            try:
                entries = response.json()
                if not isinstance(entries, list) or len(entries) > PAGE_SIZE:
                    raise ValueError
                for entry in entries:
                    name = entry["name"]
                    if (
                        not isinstance(name, str) or not name or name in {".", ".."}
                        or "/" in name or "\\" in name or any(ord(c) < 32 for c in name)
                    ):
                        raise ValueError
                    key = prefix + "/" + name
                    if not key.startswith(root):
                        raise ValueError
                    object_id = entry["id"]
                    if object_id is None:
                        if entry.get("metadata") is not None:
                            raise ValueError
                        folders.append((key, depth + 1))
                    else:
                        if not isinstance(object_id, str) or not object_id:
                            raise ValueError
                        objects.add(key)
            except (ValueError, TypeError, KeyError):
                raise AppError("deletion_cleanup_failed", "Storage returned an unsafe or invalid object listing.", 503) from None
            if len(entries) < PAGE_SIZE:
                break
            offset += PAGE_SIZE
    return sorted(objects)


def purge_project_objects(
    repo: Repository, owner_id: UUID, project_id: UUID, check_active: Callable[[], None]
) -> int:
    """Only call after an owner-authorized deletion fence and active lease check."""
    root = project_prefix(owner_id, project_id)
    removed = 0
    try:
        for _ in range(MAX_PASSES):
            objects = _collect_objects(repo, root, check_active)
            if not objects:
                check_active()
                return removed
            # Collect each pass before deletion so pagination offsets cannot skip objects.
            for offset in range(0, len(objects), PAGE_SIZE):
                check_active()
                batch = objects[offset:offset + PAGE_SIZE]
                repo.request(
                    "DELETE", f"/storage/v1/object/{repo.settings.storage_bucket}",
                    json={"prefixes": batch},
                )
                removed += len(batch)
        raise AppError(
            "deletion_cleanup_failed", "Storage is still changing; deletion remains pending and must be retried.", 503
        )
    except AppError as exc:
        if exc.code in {"lease_lost", "job_timeout", "deletion_cleanup_failed"}:
            raise
        raise AppError(
            "deletion_cleanup_failed", "Storage cleanup failed; deletion remains pending.", 503,
            transient=exc.transient,
        ) from None
