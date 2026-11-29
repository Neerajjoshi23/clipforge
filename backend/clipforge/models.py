from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, StrictInt, field_validator


class InputModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Range(InputModel):
    start_ms: StrictInt = Field(ge=0)
    end_ms: StrictInt = Field(gt=0)


class Segment(Range):
    id: str
    text: str


class Word(Range):
    text: str


class Transcript(InputModel):
    segments: list[Segment]
    words: list[Word] = Field(default_factory=list)


class Project(BaseModel):
    id: UUID
    name: str
    source_filename: str
    source_key: str
    status: Literal["uploading", "processing", "ready", "failed", "deleting"]
    duration_ms: int | None
    latest_version_id: UUID | None
    transcript: Transcript | None


class Version(BaseModel):
    id: UUID
    project_id: UUID
    base_version_id: UUID | None
    removals: list[Range]
    created_at: str


class Suggestion(Range):
    id: str
    reason: str


class JobError(BaseModel):
    code: str
    message: str


class DeletionStatus(BaseModel):
    status: Literal["pending", "failed", "deleted"]
    message: str
    purge_after: str | None
    error: JobError | None
    phase: Literal["queued", "initial_cleanup", "waiting_for_expiry", "final_cleanup", "complete"] | None = None


class JobResult(BaseModel):
    suggestions: list[Suggestion] | None = None
    version_id: UUID | None = None


class Job(BaseModel):
    id: UUID
    project_id: UUID
    type: Literal["transcribe", "suggest", "export"]
    status: Literal["queued", "running", "succeeded", "failed"]
    stage: str
    error: JobError | None
    result: JobResult | None


class CreateProject(InputModel):
    name: str = Field(min_length=1, max_length=120)
    filename: str = Field(min_length=1, max_length=200)

    @field_validator("name")
    @classmethod
    def name_not_blank(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("Name cannot be blank")
        return value.strip()

    @field_validator("filename")
    @classmethod
    def mp4_basename(cls, value: str) -> str:
        if (
            "/" in value
            or "\\" in value
            or any(ord(c) < 32 for c in value)
            or not value.lower().endswith(".mp4")
        ):
            raise ValueError("Filename must be an MP4 basename")
        return value


class SaveVersion(InputModel):
    base_version_id: UUID | None
    expected_latest_version_id: UUID | None
    removals: list[Range] = Field(max_length=1000)


class ExportVersion(InputModel):
    version_id: UUID
