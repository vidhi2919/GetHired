"""Deterministic filtering and routing rules for parsed LinkedIn hiring posts."""

from backend.models import FilterDecision, ParsedPost

TARGET_ROLE_CATEGORIES = frozenset({"SWE", "FDE", "ML", "GenAI"})


def evaluate_post(parsed: ParsedPost, min_stipend_inr: int = 40000) -> FilterDecision:
    """Route a parsed post into matched_40k, review_unlisted, or filtered_out."""
    if not parsed.is_hiring_post:
        return FilterDecision(bucket="filtered_out", reason="Not an active hiring post")

    if parsed.job_type == "fte":
        return FilterDecision(bucket="filtered_out", reason="FTE only (internship required)")

    if parsed.role_category not in TARGET_ROLE_CATEGORIES:
        return FilterDecision(
            bucket="filtered_out",
            reason=f"Role category '{parsed.role_category}' outside SWE/FDE/ML/GenAI",
        )

    if not parsed.is_india_or_remote:
        return FilterDecision(
            bucket="filtered_out",
            reason=f"Location '{parsed.location}' is neither India nor Remote",
        )

    if parsed.stipend_status == "unpaid":
        return FilterDecision(bucket="filtered_out", reason="Unpaid internship")

    if parsed.stipend_monthly_inr is not None:
        if parsed.stipend_monthly_inr >= min_stipend_inr:
            return FilterDecision(
                bucket="matched_40k",
                reason=f"Explicit stipend ₹{parsed.stipend_monthly_inr:,}/mo >= ₹{min_stipend_inr:,}",
            )
        return FilterDecision(
            bucket="filtered_out",
            reason=f"Stipend ₹{parsed.stipend_monthly_inr:,}/mo < ₹{min_stipend_inr:,}",
        )

    return FilterDecision(
        bucket="review_unlisted",
        reason="Target role & location match; stipend unlisted or non-numeric",
    )
