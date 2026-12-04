"""Integration tests for the FastAPI ingestion and sync pipeline."""

from pathlib import Path

from fastapi.testclient import TestClient

from backend.config import Settings
from backend.db import Database
from backend.main import create_app
from backend.models import ParsedPost, RawPost
from backend.sheets import build_sheet_row


class FakeParser:
    def __init__(self, mapping: dict[str, ParsedPost]) -> None:
        self.mapping = mapping
        self.calls = 0

    def parse_posts(self, posts: list[RawPost]) -> dict[str, ParsedPost]:
        self.calls += 1
        return {p.post_urn: self.mapping[p.post_urn] for p in posts if p.post_urn in self.mapping}


class FakeSyncer:
    def __init__(self) -> None:
        self.synced_batches: list[list[str]] = []

    def sync_pending(self, db: Database) -> int:
        rows = db.get_unsynced_sheet_rows()
        for row in rows:
            # Verify sheet row builder works cleanly on persisted records
            cells = build_sheet_row(row)
            assert len(cells) == 12
        ids = [r["short_id"] for r in rows]
        if ids:
            self.synced_batches.append(ids)
            db.mark_sheet_synced(ids, "FakeTab")
        return len(ids)


def test_ingest_pipeline_end_to_end(tmp_path: Path):
    db = Database(tmp_path / "api.db")
    parser = FakeParser(
        {
            "urn:li:activity:1": ParsedPost(
                post_urn="urn:li:activity:1",
                is_hiring_post=True,
                company="AlphaAI",
                role="GenAI Intern",
                role_category="GenAI",
                job_type="intern",
                stipend_raw="45k/month",
                stipend_monthly_inr=45000,
                stipend_status="listed",
                location="Bengaluru",
                is_india_or_remote=True,
                apply_via="email",
                target_email="careers@alpha.ai",
                special_instructions="Subject: GenAI Intern",
                requirements_summary="Python, LLMs",
            ),
            "urn:li:activity:2": ParsedPost(
                post_urn="urn:li:activity:2",
                is_hiring_post=True,
                company="BetaLabs",
                role="SWE Intern",
                role_category="SWE",
                job_type="intern",
                stipend_raw="Paid",
                stipend_monthly_inr=None,
                stipend_status="unlisted",
                location="Remote",
                is_india_or_remote=True,
                apply_via="google_form",
                form_url="https://docs.google.com/forms/d/e/ABC/viewform",
                requirements_summary="React, Go",
            ),
            "urn:li:activity:3": ParsedPost(
                post_urn="urn:li:activity:3",
                is_hiring_post=True,
                company="LowPay",
                role="SWE Intern",
                role_category="SWE",
                job_type="intern",
                stipend_raw="15k",
                stipend_monthly_inr=15000,
                stipend_status="listed",
                location="Delhi",
                is_india_or_remote=True,
                apply_via="email",
                target_email="hr@lowpay.in",
                requirements_summary="Node.js",
            ),
        }
    )
    syncer = FakeSyncer()
    settings = Settings(db_path=tmp_path / "api.db", enable_sheets_sync=True)
    app = create_app(settings=settings, db=db, parser=parser, syncer=syncer)
    client = TestClient(app)

    health = client.get("/health")
    assert health.status_code == 200
    assert health.json()["gemini_configured"] is True

    payload = {
        "posts": [
            {
                "post_urn": "urn:li:activity:1",
                "post_url": "https://www.linkedin.com/feed/update/urn:li:activity:1/",
                "body_text": "Hiring GenAI Intern 45k/month BLR mail careers@alpha.ai",
            },
            {
                "post_urn": "urn:li:activity:2",
                "post_url": "https://www.linkedin.com/feed/update/urn:li:activity:2/",
                "body_text": "Hiring SWE Intern Remote Paid fill form",
            },
            {
                "post_urn": "urn:li:activity:3",
                "post_url": "https://www.linkedin.com/feed/update/urn:li:activity:3/",
                "body_text": "Hiring SWE Intern 15k Delhi",
            },
            {
                "post_urn": "urn:li:activity:4",
                "post_url": "https://www.linkedin.com/feed/update/urn:li:activity:4/",
                "body_text": "Unparseable post simulation",
            },
        ]
    }

    resp = client.post("/ingest/posts", json=payload)
    assert resp.status_code == 200
    data = resp.json()
    assert data["received"] == 4
    assert data["new_posts"] == 4
    assert data["matched_40k"] == 1
    assert data["review_unlisted"] == 1
    assert data["filtered_out"] == 1
    assert data["parse_errors"] == 1
    assert data["synced_to_sheets"] == 2

    # Resending same posts skips already-seen URNs without calling Gemini again
    resp2 = client.post("/ingest/posts", json=payload)
    assert resp2.status_code == 200
    data2 = resp2.json()
    assert data2["new_posts"] == 0
    assert data2["duplicates_skipped"] == 4
    assert parser.calls == 1

    stats = client.get("/stats").json()
    assert stats["total_posts"] == 4
    assert stats["unsynced_qualified"] == 0
