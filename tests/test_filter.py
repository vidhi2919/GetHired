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
    assert evaluate_post(_make_post(role_category="NonTech", role="Marketing Intern")).bucket == "filtered_out"
    assert (
        evaluate_post(
            _make_post(role_category="OtherTech", role="UI/UX Design Intern", requirements_summary="Figma")
        ).bucket
        == "filtered_out"
    )


def test_techy_other_tech_role_goes_to_review():
    decision = evaluate_post(_make_post(role_category="OtherTech", role="Software Developer Intern"))
    assert decision.bucket == "review_unlisted"


def test_unknown_location_goes_to_review_not_dropped():
    decision = evaluate_post(_make_post(is_india_or_remote=None, location="Unspecified"))
    assert decision.bucket == "review_unlisted"
    assert "Location not stated" in decision.reason


def test_stipend_ranges():
    reaches = evaluate_post(_make_post(stipend_monthly_inr=30000, stipend_monthly_inr_max=50000))
    assert reaches.bucket == "review_unlisted"
    below = evaluate_post(_make_post(stipend_monthly_inr=15000, stipend_monthly_inr_max=25000))
    assert below.bucket == "filtered_out"
    up_to = evaluate_post(_make_post(stipend_monthly_inr=None, stipend_monthly_inr_max=60000))
    assert up_to.bucket == "review_unlisted"


def test_non_india_onsite_filtered_out():
    assert evaluate_post(_make_post(is_india_or_remote=False, location="San Francisco")).bucket == "filtered_out"


def test_non_hiring_post_filtered_out():
    assert evaluate_post(_make_post(is_hiring_post=False)).bucket == "filtered_out"
