"""Gemini API structured post parser with batching and fallback handling."""

import json
import logging
from typing import Protocol

from google import genai
from google.genai import types

from backend.models import ParsedBatchResponse, ParsedPost, RawPost

logger = logging.getLogger(__name__)

SYSTEM_PROMPT = """You extract structured hiring metadata from LinkedIn posts (and their top comments/links).
Return one item per input post, preserving the exact `post_urn`.

Extraction rules:
1. `is_hiring_post`: true only if the post is actively recruiting / inviting applications for a role. Posts bragging about getting hired, sharing general advice, or promoting courses/agencies must be false.
2. `job_type`:
   - "intern": internship, summer/winter intern, trainee/apprentice intern.
   - "fte": full-time only (no intern option).
   - "both": hiring both interns and full-time.
   - "unclear": hiring tech talent but unclear whether intern or FTE.
3. `role_category`:
   - "SWE": Software Engineer, Backend, Frontend, Full Stack, Mobile, DevOps, Founding Engineer, SDE.
   - "FDE": Forward Deployed Engineer, Solutions Engineer, Field Engineer.
   - "ML": Machine Learning, Deep Learning, Computer Vision, NLP, Research Intern.
   - "GenAI": Generative AI, LLM, AI Engineer, RAG, AI Agents.
   - "OtherTech": Data Analyst, QA/Testing, UI/UX, WordPress, IT Support, Product Management.
   - "NonTech": Sales, Marketing, HR, Finance, Operations, Content, Business Development.
4. Stipend normalization (`stipend_monthly_inr`, `stipend_raw`, `stipend_status`):
   - Only populate `stipend_monthly_inr` as a monthly INR integer when an internship stipend is explicitly stated.
   - Examples: "40k/mo" -> 40000; "0.5L" -> 50000; "10k/week" -> 40000; "$600/month" -> 50400 (use ~84 INR/USD and mention approximation in `stipend_raw`).
   - If the post states a range like "35k - 50k", use the upper-reasonable or midpoint? Use the lower bound if written as "up to 50k" -> wait: for "up to X", put X only if realistic, or better: for a range "40k-60k", use the minimum (40000); for "up to 45k", use 45000 and note "up to" in `stipend_raw`.
   - If only a full-time PPO / annual CTC (e.g., "12 LPA after internship") is mentioned without monthly stipend, set `stipend_monthly_inr = null`, `stipend_status = "unlisted"`, and mention it in `special_instructions`.
   - If unpaid / volunteer / equity-only without pay, set `stipend_status = "unpaid"` and `stipend_monthly_inr = 0`.
   - If no stipend amount is given (or only "Paid" / "Competitive"), set `stipend_monthly_inr = null` and `stipend_status = "unlisted"`.
5. `is_india_or_remote`: true if Remote (worldwide or India-friendly) OR located in any Indian city/state (e.g., Bengaluru, Mumbai, Delhi NCR, Gurgaon, Noida, Hyderabad, Pune, Chennai, India). False if explicitly US/EU/UK onsite or restricted to non-India work authorization.
6. Application targets (`apply_via`, `target_email`, `form_url`, `other_apply_url`):
   - Check BOTH the post body AND `comments_text` / `extracted_links`! Many posts put Google Forms or emails in the first comment.
   - Google Forms match `docs.google.com/forms` or `forms.gle`.
   - If both an email and a Google Form are given, set `apply_via = "both"`.
7. `special_instructions`: Capture required subject lines, specific project/portfolio requests, custom questions, or whether the link was found in comments. Keep concise.
8. `requirements_summary`: Concise 1-line summary of required skills/tech stack/duration.
"""


class PostParser(Protocol):
    """Interface for LLM-backed post parsers."""

    def parse_posts(self, posts: list[RawPost]) -> dict[str, ParsedPost]:
        """Parse raw posts into a mapping of post_urn -> ParsedPost."""
        ...


def _format_posts_payload(posts: list[RawPost]) -> str:
    serialized = [
        {
            "post_urn": p.post_urn,
            "author": p.author,
            "posted_age": p.posted_age,
            "body_text": p.body_text[:3500],
            "comments_text": [c[:800] for c in p.comments_text[:4]],
            "extracted_links": p.extracted_links[:15],
        }
        for p in posts
    ]
    return json.dumps(serialized, ensure_ascii=False)


class GeminiPostParser:
    """Structured LinkedIn post parser backed by Google AI Studio Gemini API."""

    def __init__(self, api_key: str, model: str = "gemini-3.5-flash-lite", batch_size: int = 10) -> None:
        if not api_key:
            raise ValueError("GEMINI_API_KEY is required to run GeminiPostParser.")
        self.client = genai.Client(api_key=api_key)
        self.model = model
        self.batch_size = max(1, batch_size)

    def _call_gemini(self, posts: list[RawPost]) -> list[ParsedPost]:
        prompt = (
            "Extract structured hiring details for each LinkedIn post in this JSON array:\n\n"
            f"{_format_posts_payload(posts)}"
        )
        response = self.client.models.generate_content(
            model=self.model,
            contents=prompt,
            config=types.GenerateContentConfig(
                system_instruction=SYSTEM_PROMPT,
                response_mime_type="application/json",
                response_schema=ParsedBatchResponse,
                temperature=0.1,
            ),
        )
        if response.parsed is not None and isinstance(response.parsed, ParsedBatchResponse):
            return response.parsed.items
        raw_text = response.text or "{}"
        parsed_obj = ParsedBatchResponse.model_validate_json(raw_text)
        return parsed_obj.items

    def parse_posts(self, posts: list[RawPost]) -> dict[str, ParsedPost]:
        """Parse posts in batches, retrying missing or failed items individually."""
        results: dict[str, ParsedPost] = {}
        for i in range(0, len(posts), self.batch_size):
            batch = posts[i : i + self.batch_size]
            try:
                items = self._call_gemini(batch)
                for item in items:
                    results[item.post_urn] = item
            except Exception as exc:
                logger.warning("Gemini batch parse failed (%s); retrying individually", exc)

            missing = [p for p in batch if p.post_urn not in results]
            if missing and len(batch) > 1:
                for single in missing:
                    try:
                        items = self._call_gemini([single])
                        for item in items:
                            results[item.post_urn] = item
                    except Exception as single_exc:
                        logger.error("Gemini single parse failed for %s: %s", single.post_urn, single_exc)
        return results
