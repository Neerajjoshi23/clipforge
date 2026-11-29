import base64
import binascii
import json
from datetime import datetime, timedelta, timezone
from time import monotonic
from urllib.parse import quote
from uuid import UUID

import httpx

from ..core.errors import AppError
from ..core.settings import Settings


DOMAIN_ERRORS = {
    "not_found": (404, "Project, version, or job was not found."),
    "save_conflict": (409, "The latest saved version changed. Reload before saving."),
    "idempotency_conflict": (409, "This idempotency key was used with another payload."),
    "not_ready": (409, "The source is not ready for this operation."),
    "queue_full": (429, "The job queue is full. Try again later."),
    "project_limit": (429, "Project limit reached."),
    "invalid_range": (400, "Removal ranges must be inside the source."),
    "empty_output": (400, "At least some source content must be retained."),
    "invalid_job": (400, "Invalid job operation."),
    "project_busy": (409, "Wait for queued or running jobs before deleting this project."),
    "project_deleting": (409, "This project is being deleted and cannot accept this operation."),
    "deletion_cleanup_failed": (503, "Deletion cleanup failed; the project remains fenced and can be retried."),
}


class Repository:
    def __init__(self, settings: Settings, client: httpx.Client | None = None):
        self.settings = settings
        self.client = client or httpx.Client(timeout=30)
        self.base = settings.supabase_url.rstrip("/")

    def close(self) -> None:
        self.client.close()

    def configured(self) -> None:
        if self.settings.missing():
            raise AppError("setup_required", "Backend Supabase settings are missing.", 503)

    def request(self, method: str, path: str, **kwargs) -> httpx.Response:
        self.configured()
        headers = {
            "apikey": self.settings.supabase_secret_key.get_secret_value(),
            **kwargs.pop("headers", {}),
        }
        try:
            response = self.client.request(
                method, self.base + path, headers=headers, **kwargs
            )
        except httpx.TransportError:
            raise AppError(
                "upstream_unavailable", "Supabase is unavailable.", 503, transient=True
            ) from None
        if response.is_success:
            return response
        try:
            body = response.json()
        except ValueError:
            body = {}
        code = body.get("code") if isinstance(body, dict) else None
        message = body.get("message", "") if isinstance(body, dict) else ""
        if code in {"42P01", "42883", "PGRST202", "PGRST205"}:
            raise AppError(
                "setup_required", "Apply the ClipForge SQL migration before use.", 503
            )
        if message in DOMAIN_ERRORS:
            status, safe_message = DOMAIN_ERRORS[message]
            raise AppError(message, safe_message, status)
        if response.status_code == 404 and path.startswith("/storage/"):
            raise AppError("source_missing", "The storage object was not found.", 409)
        raise AppError(
            "upstream_unavailable",
            "Supabase rejected the operation.",
            503,
            transient=response.status_code >= 500 or response.status_code == 429,
        )

    def authenticate(self, token: str) -> str:
        self.configured()
        try:
            response = self.client.get(
                self.base + "/auth/v1/user",
                headers={
                    "apikey": self.settings.supabase_publishable_key.get_secret_value(),
                    "Authorization": "Bearer " + token,
                },
            )
        except httpx.TransportError:
            raise AppError("auth_unavailable", "Authentication is unavailable.", 503) from None
        if response.status_code in (401, 403):
            raise AppError("unauthorized", "A valid Supabase session is required.", 401)
        if not response.is_success:
            raise AppError("auth_unavailable", "Authentication is unavailable.", 503)
        try:
            return str(UUID(response.json()["id"]))
        except (ValueError, KeyError, TypeError):
            raise AppError("auth_unavailable", "Authentication response was invalid.", 503) from None

    def health(self) -> dict[str, str]:
        missing = self.settings.missing(providers=True)
        if missing:
            return {"status": "setup_required", "message": "Missing settings: " + ", ".join(missing)}
        try:
            self.rpc("clipforge_health", {})
            self.require_deletion_schema()
        except AppError as exc:
            return {"status": "setup_required", "message": exc.message}
        return {"status": "ok", "message": "ClipForge schema and backend configuration are ready."}

    def require_deletion_schema(self) -> None:
        if self.rpc("clipforge_deletion_v2_schema", {}) is not True:
            raise AppError("setup_required", "Apply required migration 003_immediate_deletion_cleanup.sql.", 503)

    def rpc(self, name: str, params: dict):
        try:
            return self.request("POST", "/rest/v1/rpc/" + name, json=params).json()
        except ValueError:
            raise AppError("upstream_unavailable", "Supabase returned invalid JSON.", 503, transient=True) from None

    def rows(self, table: str, params: dict) -> list[dict]:
        try:
            data = self.request("GET", "/rest/v1/" + table, params=params).json()
            if not isinstance(data, list) or any(not isinstance(row, dict) for row in data):
                raise ValueError
            return data
        except ValueError:
            raise AppError("upstream_unavailable", "Supabase returned invalid rows.", 503, transient=True) from None

    def project(self, owner: str, project_id: UUID | str, *, allow_deleting: bool = False) -> dict:
        rows = self.rows(
            "clipforge_projects",
            {"id": f"eq.{project_id}", "owner_id": f"eq.{owner}", "select": "*", "limit": "1"},
        )
        if not rows:
            raise AppError("not_found", "Project was not found.", 404)
        if not allow_deleting and (
            rows[0].get("deletion_requested_at") is not None or rows[0].get("status") == "deleting"
        ):
            raise AppError("project_deleting", "This project is being deleted.", 409)
        return rows[0]

    def job(self, owner: str, job_id: UUID | str) -> dict:
        rows = self.rows(
            "clipforge_jobs",
            {"id": f"eq.{job_id}", "owner_id": f"eq.{owner}", "select": "*", "limit": "1"},
        )
        if not rows:
            raise AppError("not_found", "Job was not found.", 404)
        self.project(owner, rows[0]["project_id"])
        return rows[0]

    def upload_access(self, project: dict) -> dict:
        reserved = self.rpc("clipforge_reserve_upload", {
            "p_owner": str(project["owner_id"]), "p_project": str(project["id"]),
        })
        expected = f"{UUID(str(project['owner_id']))}/{UUID(str(project['id']))}/source.mp4"
        if not isinstance(reserved, dict) or reserved.get("source_key") != expected:
            raise AppError("storage_unavailable", "Storage source scope did not match the project.", 503)
        path = reserved["source_key"]
        try:
            body = self.request(
                "POST",
                f"/storage/v1/object/upload/sign/{quote(self.settings.storage_bucket)}/{quote(path, safe='/')}",
                json={"upsert": False},
            ).json()
            token = body["token"]
            if not isinstance(token, str) or not token or len(token) > 8192:
                raise ValueError
            parts = token.split(".")
            if len(parts) != 3 or not all(parts):
                raise ValueError
            claims = json.loads(base64.urlsafe_b64decode(parts[1] + "=" * (-len(parts[1]) % 4)))
            expiry = claims["exp"]
            now = datetime.now(timezone.utc).timestamp()
            if (
                type(expiry) is not int or expiry <= now or expiry > now + 2 * 3600 + 300
            ):
                raise ValueError
        except (ValueError, TypeError, KeyError, binascii.Error):
            # Read the trusted Storage response's expiry, not JWT authentication.
            raise AppError("storage_unavailable", "Storage upload grant expiry could not be confirmed.", 503) from None
        finalized = self.rpc("clipforge_finalize_upload", {
            "p_owner": str(project["owner_id"]), "p_project": str(project["id"]),
            "p_expires_at": datetime.fromtimestamp(expiry, timezone.utc).isoformat(),
        })
        try:
            if (
                not isinstance(finalized, dict) or finalized.get("source_key") != expected
                or finalized.get("id") != str(project["id"]) or finalized.get("owner_id") != str(project["owner_id"])
                or finalized.get("status") != "uploading" or finalized.get("deletion_requested_at") is not None
            ):
                raise ValueError
            stored_deadline = datetime.fromisoformat(finalized["upload_access_until"])
            if stored_deadline.tzinfo is None or stored_deadline.timestamp() < expiry + 300:
                raise ValueError
        except (ValueError, TypeError, KeyError):
            raise AppError("storage_unavailable", "Upload grant finalization could not be confirmed.", 503) from None
        return {"bucket": self.settings.storage_bucket, "path": path, "token": token}

    def download_access(self, path: str) -> dict:
        body = self.request(
            "POST",
            f"/storage/v1/object/sign/{quote(self.settings.storage_bucket)}/{quote(path, safe='/')}",
            json={"expiresIn": 600},
        ).json()
        url = body.get("signedURL") or body.get("signedUrl")
        if not isinstance(url, str) or not url.startswith("/object/sign/"):
            raise AppError("storage_unavailable", "Storage did not return download access.", 503)
        return {
            "url": self.base + "/storage/v1" + url,
            "expires_at": (datetime.now(timezone.utc) + timedelta(seconds=600)).isoformat(),
        }

    def download(self, key: str, target, max_bytes: int = 40 * 1024 * 1024) -> None:
        self.configured()
        deadline = monotonic() + 120
        try:
            with self.client.stream(
                "GET",
                self.base + f"/storage/v1/object/{quote(self.settings.storage_bucket)}/{quote(key, safe='/')}",
                headers={"apikey": self.settings.supabase_secret_key.get_secret_value()},
                timeout=120,
            ) as response:
                if not response.is_success:
                    raise AppError(
                        "source_unavailable", "Source download failed.", 503,
                        transient=response.status_code >= 500 or response.status_code == 429,
                    )
                count = 0
                with target.open("wb") as output:
                    for chunk in response.iter_bytes():
                        if monotonic() > deadline:
                            raise AppError("upstream_unavailable", "Source download exceeded its deadline.", 503, transient=True)
                        count += len(chunk)
                        if count > max_bytes:
                            raise AppError("media_too_large", "Media exceeds the 40 MB limit.")
                        output.write(chunk)
        except httpx.TransportError:
            raise AppError(
                "upstream_unavailable", "Source download was interrupted.", 503, transient=True
            ) from None

    def upload(self, key: str, source) -> None:
        with source.open("rb") as content:
            self.request(
                "POST",
                f"/storage/v1/object/{quote(self.settings.storage_bucket)}/{quote(key, safe='/')}",
                content=content,
                headers={"Content-Type": "video/mp4", "x-upsert": "false"},
                timeout=120,
            )

    def discard_output(self, key: str) -> None:
        self.request(
            "DELETE", f"/storage/v1/object/{quote(self.settings.storage_bucket)}",
            json={"prefixes": [key]},
        )
