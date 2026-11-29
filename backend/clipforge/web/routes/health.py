from fastapi import APIRouter

from ..dependencies import Repo


router = APIRouter()


@router.get("/health")
def health(repo: Repo):
    return repo.health()
