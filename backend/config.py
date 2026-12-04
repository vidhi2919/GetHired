"""Application configuration loaded from environment variables / .env."""

from functools import lru_cache
from pathlib import Path
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """Runtime settings for the GetHired local backend."""

    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    gemini_api_key: str = ""
    gemini_model: str = "gemini-3.5-flash-lite"

    google_spreadsheet_id: str = ""
    google_credentials_path: Path = Path("credentials.json")
    google_token_path: Path = Path("token.json")
    enable_sheets_sync: bool = True

    min_stipend_inr: int = 40000
    gemini_batch_size: int = 10
    db_path: Path = Path("data/gethired.db")

    host: str = "127.0.0.1"
    port: int = 8765


@lru_cache
def get_settings() -> Settings:
    """Return cached Settings instance."""
    return Settings()
