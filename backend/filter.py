"""Deterministic filtering and routing rules for parsed LinkedIn hiring posts.

Principle: only drop a post when it clearly fails a requirement. Anything
uncertain (unknown location, unlisted stipend, a range that reaches the
minimum, a tech-sounding role Gemini labelled OtherTech) goes to Review.
"""

import re

from backend.models import FilterDecision, ParsedPost

TARGET_ROLE_CATEGORIES = frozenset({"SWE", "FDE", "ML", "GenAI"})

TECHISH_ROLE_RE = re.compile(
    r"(engineer|engineering|developer|sde|software|programmer|\bai\b|\bml\b|machine learning|"
    r"data scien|deep learning|\bllm|genai|gen ai|backend|back-end|frontend|front-end|full.?stack|"
    r"devops|cloud|research|tech intern|technical intern|product engineer)",
    re.IGNORECASE,
)


def _review(reason: str) -> FilterDecision:
    return FilterDecision(bucket="review_unlisted", reason=reason)


def _drop(reason: str) -> FilterDecision:
    return FilterDecision(bucket="filtered_out", reason=reason)


def evaluate_post(parsed: ParsedPost, min_stipend_inr: int = 40000) -> FilterDecision:
    """Route a parsed post into matched_40k, review_unlisted, or filtered_out."""
    if not parsed.is_hiring_post:
        return _drop("Not an active hiring post")

    if parsed.job_type == "fte":
        return _drop("FTE only (internship required)")

    if parsed.role_category == "NonTech":
        return _drop(f"Non-tech role ({parsed.role})")

    notes: list[str] = []
    if parsed.role_category not in TARGET_ROLE_CATEGORIES:
        # OtherTech: keep only if the role title still sounds like engineering/AI.
        if TECHISH_ROLE_RE.search(f"{parsed.role} {parsed.requirements_summary}"):
            notes.append(f"Role labelled '{parsed.role_category}' but looks technical")
        else:
            return _drop(f"Role '{parsed.role}' ({parsed.role_category}) outside SWE/FDE/ML/GenAI")

    if parsed.is_india_or_remote is False:
        return _drop(f"Location '{parsed.location}' is neither India nor Remote")
    if parsed.is_india_or_remote is None:
        notes.append("Location not stated")

    if parsed.stipend_status == "unpaid":
        return _drop("Unpaid internship")

    low = parsed.stipend_monthly_inr
    high = parsed.stipend_monthly_inr_max
    if low is not None and low > 0:
        if low >= min_stipend_inr and not notes:
            return FilterDecision(
                bucket="matched_40k",
                reason=f"Explicit stipend ₹{low:,}/mo >= ₹{min_stipend_inr:,}",
            )
        if low >= min_stipend_inr:
            return _review(f"Stipend ₹{low:,}/mo OK; " + "; ".join(notes))
        if high is not None and high >= min_stipend_inr:
            return _review(f"Stipend range ₹{low:,}–₹{high:,}/mo reaches ₹{min_stipend_inr:,}")
        return _drop(f"Stipend ₹{low:,}/mo < ₹{min_stipend_inr:,}")

    notes.insert(0, "Stipend unlisted or non-numeric")
    return _review("; ".join(notes))
