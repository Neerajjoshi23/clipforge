from typing import Annotated

from fastapi import Depends, Header, Request

from ..core.errors import AppError
from ..integrations.repository import Repository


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
