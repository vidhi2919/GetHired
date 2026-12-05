"""Pydantic schemas for ingestion, LLM structured parsing, filtering, and API responses."""

from typing import Literal, Optional
from pydantic import BaseModel, Field


RoleCategory = Literal["SWE", "FDE", "ML", "GenAI", "OtherTech", "NonTech"]
JobType = Literal["intern", "fte", "both", "unclear"]
StipendStatus = Literal["listed", "unlisted", "unpaid"]
ApplyVia = Literal["email", "google_form", "both", "dm_comment", "external_link", "unclear"]
Bucket = Literal["matched_40k", "review_unlisted", "filtered_out", "parse_error", "prefiltered"]
PostLinkKind = Literal["post", "author_activity", "page"]


class RawPost(BaseModel):
    """Raw LinkedIn post payload sent by the Chrome extension."""

    post_urn: str = Field(
        ...,
        min_length=1,
        description="urn:li:activity:... when LinkedIn exposes it, else a stable content key (key:...)",
    )
    post_url: str = Field(..., min_length=1)
    post_link_kind: PostLinkKind = "post"
    author: str = ""
    author_url: str = ""
    posted_age: str = ""
    body_text: str = Field(..., min_length=1)
    comments_text: list[str] = Field(default_factory=list)
    extracted_links: list[str] = Field(default_factory=list)
    query_tag: str = ""


class IngestRequest(BaseModel):
    """Batch ingestion request from the Chrome extension."""

    posts: list[RawPost] = Field(default_factory=list)
    source: str = "chrome_extension"
    debug_info: list[dict] = Field(default_factory=list)


class ParsedPost(BaseModel):
    """Structured extraction schema returned by Gemini for one LinkedIn post."""

    post_urn: str
    is_hiring_post: bool
    company: str = "Unknown"
    role: str = "Unknown"
    role_category: RoleCategory = "OtherTech"
    job_type: JobType = "unclear"
    stipend_raw: Optional[str] = None
    stipend_monthly_inr: Optional[int] = None
    stipend_status: StipendStatus = "unlisted"
    stipend_monthly_inr_max: Optional[int] = None
    location: str = "Unspecified"
    is_india_or_remote: Optional[bool] = None
    apply_via: ApplyVia = "unclear"
    target_email: Optional[str] = None
    form_url: Optional[str] = None
    other_apply_url: Optional[str] = None
    special_instructions: Optional[str] = None
    requirements_summary: str = ""


class ParsedBatchResponse(BaseModel):
    """Top-level JSON schema wrapper for batched Gemini responses."""

    items: list[ParsedPost]


class FilterDecision(BaseModel):
    """Deterministic routing outcome for a parsed post."""

    bucket: Literal["matched_40k", "review_unlisted", "filtered_out"]
    reason: str


class IngestResponse(BaseModel):
    """Summary returned to the Chrome extension after ingesting a batch."""

    received: int
    new_posts: int
    duplicates_skipped: int
    matched_40k: int
    review_unlisted: int
    filtered_out: int
    prefiltered: int = 0
    parse_errors: int
    synced_to_sheets: int
    sync_error: Optional[str] = None


class SeenCheckRequest(BaseModel):
    """Post keys the extension wants to know about before sending full posts."""

    keys: list[str] = Field(default_factory=list)


class ReprocessRequest(BaseModel):
    """Re-run prefilter/Gemini/filter on stored posts after rule changes."""

    buckets: list[Bucket] = Field(default_factory=lambda: ["prefiltered", "filtered_out", "parse_error"])
    limit: int = Field(default=200, ge=1, le=2000)
