"""Unit tests for SQLite persistence, deduplication, and URL/email normalization."""

from pathlib import Path

from backend.db import Database, normalize_email, normalize_form_url
from backend.models import ParsedPost, RawPost


def _raw(urn: str, body: str = "Hiring GenAI intern") -> RawPost:
    return RawPost(
        post_urn=urn,
        post_url=f"https://www.linkedin.com/feed/update/{urn}/",
        author="Founder",
        body_text=body,
    )


def _parsed(urn: str, email: str | None = None, form_url: str | None = None) -> ParsedPost:
    return ParsedPost(
        post_urn=urn,
        is_hiring_post=True,
        company="StartupX",
        role="ML Intern",
        role_category="ML",
        job_type="intern",
        stipend_monthly_inr=50000,
        stipend_status="listed",
        location="Remote",
        is_india_or_remote=True,
        apply_via="email" if email else "google_form",
        target_email=email,
        form_url=form_url,
    )


def test_normalization_preserves_google_form_case():
    assert normalize_email("  HR@Startup.AI ") == "hr@startup.ai"
    url1 = normalize_form_url("HTTPS://Docs.Google.com/forms/d/e/1FAIpQLScAbC/viewform?usp=sf_link")
    url2 = normalize_form_url("https://docs.google.com/forms/d/e/1FAIpQLScAbC/viewform/")
    assert url1 == url2
    assert "1FAIpQLScAbC" in url1


def test_dedup_unseen_and_duplicate_target(tmp_path: Path):
    db = Database(tmp_path / "test.db")
    p1 = _raw("urn:li:activity:111")
    p2 = _raw("urn:li:activity:222")

    unseen = db.filter_unseen_posts([p1, p1, p2])
    assert [p.post_urn for p in unseen] == ["urn:li:activity:111", "urn:li:activity:222"]

    sid1 = db.save_processed_post(
        raw=p1,
        parsed=_parsed("urn:li:activity:111", email="Jobs@StartupX.com"),
        bucket="matched_40k",
        filter_reason="ok",
    )

    assert db.filter_unseen_posts([p1, p2]) == [p2]
    dup = db.find_duplicate_target("jobs@startupx.com", None, exclude_urn="urn:li:activity:222")
    assert dup == sid1


def test_unsynced_rows_and_mark_synced(tmp_path: Path):
    db = Database(tmp_path / "test.db")
    p1 = _raw("urn:li:activity:101")
    p2 = _raw("urn:li:activity:102")

    sid1 = db.save_processed_post(
        raw=p1,
        parsed=_parsed("urn:li:activity:101", form_url="https://forms.gle/XyZ123"),
        bucket="matched_40k",
        filter_reason="ok",
    )
    db.save_processed_post(
        raw=p2,
        parsed=_parsed("urn:li:activity:102"),
        bucket="filtered_out",
        filter_reason="low stipend",
    )

    pending = db.get_unsynced_sheet_rows()
    assert len(pending) == 1
    assert pending[0]["short_id"] == sid1

    db.mark_sheet_synced([sid1], "Matched (40k+)")
    assert db.get_unsynced_sheet_rows() == []


def test_parse_errors_are_retried_then_given_up(tmp_path: Path):
    db = Database(tmp_path / "test.db")
    p1 = _raw("key:abc")
    for _ in range(3):
        assert db.filter_unseen_posts([p1]) == [p1]
        db.save_processed_post(raw=p1, parsed=None, bucket="parse_error", filter_reason="x")
    assert db.filter_unseen_posts([p1]) == []
    assert db.seen_keys(["key:abc", "key:new"]) == ["key:abc"]


def test_reprocess_updates_bucket(tmp_path: Path):
    db = Database(tmp_path / "test.db")
    p1 = _raw("key:re1")
    db.save_processed_post(raw=p1, parsed=None, bucket="prefiltered", filter_reason="old rule")
    loaded = db.get_posts_for_reprocess(["prefiltered"], limit=10)
    assert [p.post_urn for p in loaded] == ["key:re1"]
    db.save_processed_post(raw=p1, parsed=_parsed("key:re1"), bucket="matched_40k", filter_reason="new rule")
    assert db.get_posts_for_reprocess(["prefiltered"], limit=10) == []
    assert len(db.get_unsynced_sheet_rows()) == 1
