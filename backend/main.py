"""FastAPI local server and ingestion orchestration for GetHired V1."""

import logging
from typing import Optional, Protocol

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from backend.config import Settings, get_settings
from backend.db import Database
from backend.filter import evaluate_post
from backend.models import IngestRequest, IngestResponse
from backend.parser import GeminiPostParser, PostParser
from backend.sheets import SheetsSyncer

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger(__name__)


class SheetSyncProtocol(Protocol):
    """Protocol for syncing qualified SQLite rows to Google Sheets."""

    def sync_pending(self, db: Database) -> int:
        ...


class IngestionPipeline:
    """Coordinates deduplication, Gemini parsing, deterministic filtering, and Sheets sync."""

    def __init__(
        self,
        *,
        db: Database,
        parser: Optional[PostParser],
        syncer: Optional[SheetSyncProtocol],
        min_stipend_inr: int = 40000,
    ) -> None:
        self.db = db
        self.parser = parser
        self.syncer = syncer
        self.min_stipend_inr = min_stipend_inr

    def ingest(self, req: IngestRequest) -> IngestResponse:
        received = len(req.posts)
        unseen = self.db.filter_unseen_posts(req.posts)
        duplicates_skipped = received - len(unseen)

        matched_count = 0
        review_count = 0
        filtered_count = 0
        parse_error_count = 0
        errors: list[str] = []

        if unseen:
            if self.parser is None:
                raise RuntimeError("GEMINI_API_KEY is not configured; cannot parse new posts.")

            parsed_map = self.parser.parse_posts(unseen)

            for raw in unseen:
                parsed = parsed_map.get(raw.post_urn)
                if parsed is None:
                    parse_error_count += 1
                    self.db.save_processed_post(
                        raw=raw,
                        parsed=None,
                        bucket="parse_error",
                        filter_reason="Gemini returned no structured item",
                    )
                    continue

                decision = evaluate_post(parsed, min_stipend_inr=self.min_stipend_inr)
                dup_of = self.db.find_duplicate_target(
                    email=parsed.target_email,
                    form_url=parsed.form_url,
                    exclude_urn=raw.post_urn,
                )
                self.db.save_processed_post(
                    raw=raw,
                    parsed=parsed,
                    bucket=decision.bucket,
                    filter_reason=decision.reason,
                    duplicate_target_of=dup_of,
                )

                if decision.bucket == "matched_40k":
                    matched_count += 1
                elif decision.bucket == "review_unlisted":
                    review_count += 1
                else:
                    filtered_count += 1

        synced_count, sync_error = self._sync_sheets()
        if sync_error:
            errors.append(sync_error)
        if received == 0 and req.debug_info:
            logger.info("Zero posts received; extension debug_info=%s", req.debug_info)
            errors.append(f"debug:{req.debug_info}")

        self.db.record_run(
            source=req.source,
            received_count=received,
            new_count=len(unseen),
            matched_count=matched_count,
            review_count=review_count,
            filtered_count=filtered_count,
            parse_error_count=parse_error_count,
            synced_count=synced_count,
            errors=" | ".join(errors),
        )

        return IngestResponse(
            received=received,
            new_posts=len(unseen),
            duplicates_skipped=duplicates_skipped,
            matched_40k=matched_count,
            review_unlisted=review_count,
            filtered_out=filtered_count,
            parse_errors=parse_error_count,
            synced_to_sheets=synced_count,
            sync_error=sync_error,
        )

    def _sync_sheets(self) -> tuple[int, Optional[str]]:
        if self.syncer is None:
            return 0, None
        try:
            synced = self.syncer.sync_pending(self.db)
            return synced, None
        except Exception as exc:
            logger.exception("Google Sheets sync failed")
            return 0, str(exc)


def create_app(
    settings: Optional[Settings] = None,
    *,
    db: Optional[Database] = None,
    parser: Optional[PostParser] = None,
    syncer: Optional[SheetSyncProtocol] = None,
) -> FastAPI:
    """Create configured FastAPI application (supports dependency injection for tests)."""
    cfg = settings or get_settings()
    database = db or Database(cfg.db_path)

    active_parser = parser
    if active_parser is None and cfg.gemini_api_key:
        active_parser = GeminiPostParser(
            api_key=cfg.gemini_api_key,
            model=cfg.gemini_model,
            batch_size=cfg.gemini_batch_size,
        )

    active_syncer = syncer
    if active_syncer is None and cfg.enable_sheets_sync and cfg.google_spreadsheet_id:
        if cfg.google_token_path.exists() or cfg.google_credentials_path.exists():
            try:
                active_syncer = SheetsSyncer(
                    spreadsheet_id=cfg.google_spreadsheet_id,
                    credentials_path=cfg.google_credentials_path,
                    token_path=cfg.google_token_path,
                )
            except Exception as exc:
                logger.warning("SheetsSyncer initialization deferred: %s", exc)

    pipeline = IngestionPipeline(
        db=database,
        parser=active_parser,
        syncer=active_syncer,
        min_stipend_inr=cfg.min_stipend_inr,
    )

    app = FastAPI(title="GetHired Local Backend", version="1.0.0")
    app.add_middleware(
        CORSMiddleware,
        allow_origin_regex=r"^(chrome-extension://.*|http://(localhost|127\.0\.0\.1)(:\d+)?)$",
        allow_methods=["GET", "POST", "OPTIONS"],
        allow_headers=["*"],
    )

    @app.get("/health")
    def health() -> dict:
        return {
            "status": "ok",
            "version": "1.0.0",
            "gemini_configured": pipeline.parser is not None,
            "sheets_configured": pipeline.syncer is not None,
        }

    @app.get("/stats")
    def stats() -> dict:
        return database.get_stats()

    @app.post("/ingest/posts", response_model=IngestResponse)
    def ingest_posts(payload: IngestRequest) -> IngestResponse:
        return pipeline.ingest(payload)

    @app.post("/sync/sheets")
    def sync_sheets() -> dict:
        if pipeline.syncer is None:
            if cfg.enable_sheets_sync and cfg.google_spreadsheet_id:
                pipeline.syncer = SheetsSyncer(
                    spreadsheet_id=cfg.google_spreadsheet_id,
                    credentials_path=cfg.google_credentials_path,
                    token_path=cfg.google_token_path,
                )
            else:
                return {"synced": 0, "error": "Google Sheets is not configured."}
        synced, error = pipeline._sync_sheets()
        return {"synced": synced, "error": error}

    return app


app = create_app()
