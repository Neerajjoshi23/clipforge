from functools import lru_cache
from pathlib import Path
from typing import Literal

from pydantic import Field, SecretStr
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=Path(__file__).resolve().parents[1] / ".env",
        extra="ignore",
        case_sensitive=False,
    )

    supabase_url: str = ""
    supabase_publishable_key: SecretStr = SecretStr("")
    supabase_secret_key: SecretStr = SecretStr("")
    groq_key: SecretStr = SecretStr("")
    gemini_api_key: SecretStr = SecretStr("")
    gemini_model: str = "gemini-3.1-flash-lite"
    storage_bucket: Literal["clipforge-media"] = "clipforge-media"
    frontend_origin: str = "http://localhost:5173"
    worker_poll_seconds: float = Field(default=2, ge=0.1, le=60)
    job_lease_seconds: int = Field(default=120, ge=30, le=600)

    def cors_origins(self) -> list[str]:
        if self.frontend_origin in {"http://localhost:5173", "http://127.0.0.1:5173"}:
            return ["http://localhost:5173", "http://127.0.0.1:5173"]
        return [self.frontend_origin]

    def missing(self, providers: bool = False) -> list[str]:
        fields = ["supabase_url", "supabase_publishable_key", "supabase_secret_key"]
        if providers:
            fields += ["groq_key", "gemini_api_key"]
        return [
            field.upper()
            for field in fields
            if not (
                getattr(self, field).get_secret_value()
                if isinstance(getattr(self, field), SecretStr)
                else getattr(self, field)
            )
        ]


@lru_cache
def get_settings() -> Settings:
    return Settings()
