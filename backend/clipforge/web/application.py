import logging
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException as StarletteHTTPException

from ..core.errors import AppError
from ..core.settings import get_settings
from ..integrations.repository import Repository
from .routes import health, jobs, projects, versions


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


app.include_router(health.router)
app.include_router(projects.router)
app.include_router(versions.router)
app.include_router(jobs.router)
