"""Unit tests for deterministic internship filtering rules."""

from backend.filter import evaluate_post
from backend.models import ParsedPost


def _make_post(**overrides) -> ParsedPost:
    base = {
        "post_urn": "urn:li:activity:123456",
        "is_hiring_post": True,
        "company": "Acme AI",
        "role": "GenAI Intern",
        "role_category": "GenAI",
        "job_type": "intern",
        "stipend_raw": "50k/mo",
        "stipend_monthly_inr": 50000,
        "stipend_status": "listed",
        "location": "Bengaluru",
        "is_india_or_remote": True,
        "apply_via": "email",
        "target_email": "hiring@acme.ai",
        "requirements_summary": "Python, RAG, FastAPI",
    }
    base.update(overrides)
    return ParsedPost(**base)


def test_matched_40k_exact_and_above():
    assert evaluate_post(_make_post(stipend_monthly_inr=40000)).bucket == "matched_40k"
    assert evaluate_post(_make_post(stipend_monthly_inr=60000, role_category="SWE")).bucket == "matched_40k"
    assert evaluate_post(_make_post(stipend_monthly_inr=45000, role_category="FDE")).bucket == "matched_40k"
    assert evaluate_post(_make_post(stipend_monthly_inr=45000, role_category="ML")).bucket == "matched_40k"


def test_unlisted_stipend_goes_to_review():
    decision = evaluate_post(
        _make_post(stipend_raw="Competitive", stipend_monthly_inr=None, stipend_status="unlisted")
    )
    assert decision.bucket == "review_unlisted"


def test_below_min_stipend_filtered_out():
    decision = evaluate_post(_make_post(stipend_monthly_inr=25000, stipend_raw="25k"))
    assert decision.bucket == "filtered_out"


def test_unpaid_filtered_out():
    decision = evaluate_post(
        _make_post(stipend_status="unpaid", stipend_monthly_inr=None, stipend_raw="Unpaid")
    )
    assert decision.bucket == "filtered_out"


def test_fte_only_and_non_target_roles_filtered_out():
    assert evaluate_post(_make_post(job_type="fte")).bucket == "filtered_out"
    assert evaluate_post(_make_post(role_category="NonTech")).bucket == "filtered_out"
    assert evaluate_post(_make_post(role_category="OtherTech")).bucket == "filtered_out"


def test_non_india_onsite_filtered_out():
    assert evaluate_post(_make_post(is_india_or_remote=False, location="San Francisco")).bucket == "filtered_out"


def test_non_hiring_post_filtered_out():
    assert evaluate_post(_make_post(is_hiring_post=False)).bucket == "filtered_out"
