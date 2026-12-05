"""Unit tests for the local keyword check that runs before Gemini."""

from backend.models import RawPost
from backend.prefilter import prefilter_post


def _raw(body: str, comments: list[str] | None = None) -> RawPost:
    return RawPost(post_urn="key:1", post_url="https://x", body_text=body, comments_text=comments or [])


def test_internship_posts_pass():
    assert prefilter_post(_raw("We're hiring a GenAI intern! Stipend 50k. Apply via the form."))[0]
    assert prefilter_post(_raw("Looking for interns", ["Form: https://forms.gle/abc"]))[0]


def test_non_internship_posts_rejected():
    assert not prefilter_post(_raw("Excited to share I started a new role at Google!"))[0]
    assert not prefilter_post(_raw("My internship journey taught me patience and grit."))[0]
