"""Cheap local keyword check run before Gemini, to protect the free-tier quota.

It only rejects posts that clearly are not internship postings (no internship
wording at all, or no hiring/application wording). Anything borderline passes
through to Gemini. Rejected posts are stored with bucket 'prefiltered' so they
can be re-run later with POST /reprocess if these rules are loosened.
"""

import re

from backend.models import RawPost

INTERN_RE = re.compile(
    r"\b(intern|interns|internship|internships|trainee|apprentice|apprenticeship|stipend|summer\s+analyst)\b",
    re.IGNORECASE,
)
HIRING_RE = re.compile(
    r"\b(hiring|looking\s+for|we\s*['’]?re\s+looking|is\s+looking|seeking|opening|openings|opportunity|"
    r"apply|applications?|join\s+(us|our)|send\s+(your\s+)?(cv|resume)|dm\s+me|drop\s+(your\s+)?(cv|resume)|"
    r"google\s+form|forms\.gle|docs\.google\.com/forms|careers?@|jobs?@|hr@|vacanc(y|ies)|positions?|roles?)\b",
    re.IGNORECASE,
)


def _post_text(raw: RawPost) -> str:
    return "\n".join([raw.body_text, *raw.comments_text, *raw.extracted_links])


def prefilter_post(raw: RawPost) -> tuple[bool, str]:
    """Return (passes, reason). Only clear non-internship posts are rejected."""
    text = _post_text(raw)
    if not INTERN_RE.search(text):
        return False, "Prefilter: no internship/stipend wording"
    if not HIRING_RE.search(text):
        return False, "Prefilter: no hiring/application wording"
    return True, "Prefilter: passed"
