"""Gemini API structured post parser with batching and fallback handling."""

import json
import logging
from typing import Protocol

from google import genai
from google.genai import types

from backend.models import ParsedBatchResponse, ParsedPost, RawPost

logger = logging.getLogger(__name__)

SYSTEM_PROMPT = """You extract structured hiring metadata from LinkedIn posts (and their top comments/links).
Return exactly one item per input post, copying its `post_urn` unchanged. Never mix up details between posts.
Body text may include the author header line and UI words (e.g. "Follow", "Like", "3h"); ignore those.

Extraction rules:
1. `is_hiring_post`: true only if the post is actively recruiting / inviting applications. Posts about someone getting hired, general advice, course/agency promotions, or "comment 'interested'" engagement bait without a real role are false.
2. `job_type`:
   - "intern": internship, summer/winter intern, trainee/apprentice.
   - "fte": full-time only, with no internship option.
   - "both": hiring interns and full-time.
   - "unclear": hiring tech talent but it is unclear whether intern or full-time.
3. `role_category`:
   - "SWE": Software/SDE, Backend, Frontend, Full Stack, Mobile, DevOps/Cloud, Founding Engineer, and generic "tech intern" / "developer intern" / "engineering intern".
   - "FDE": Forward Deployed Engineer, Solutions Engineer, Field/Deployment Engineer.
   - "ML": Machine Learning, Data Science, Deep Learning, Computer Vision, NLP, AI Research intern.
   - "GenAI": Generative AI, LLM, AI Engineer, RAG, AI Agents.
   - "OtherTech": Data Analyst, QA/Testing, UI/UX design, WordPress, IT support, Product Management.
   - "NonTech": Sales, Marketing, HR, Finance, Operations, Content, Business Development.
   If several roles are listed, pick the best-fitting target role (SWE/FDE/ML/GenAI) if any is present.
4. Stipend (`stipend_raw`, `stipend_monthly_inr`, `stipend_monthly_inr_max`, `stipend_status`). All amounts are monthly INR integers:
   - Single amount: "40k/mo" -> 40000; "0.5L" or "50,000" -> 50000; "10k/week" -> 40000; "$600/month" -> ~50400 (84 INR/USD; say "approx" in `stipend_raw`). Put it in `stipend_monthly_inr`; leave `stipend_monthly_inr_max` null.
   - Range "30k-50k": `stipend_monthly_inr` = 30000 (lower), `stipend_monthly_inr_max` = 50000 (upper).
   - "Up to 60k": `stipend_monthly_inr` = null, `stipend_monthly_inr_max` = 60000, `stipend_status` = "listed".
   - Annual figures for an internship ("6 LPA stipend") -> divide by 12.
   - Only a full-time PPO/CTC (e.g. "12 LPA after internship") with no internship stipend -> both null, `stipend_status` = "unlisted", mention the PPO in `special_instructions`.
   - Unpaid / volunteer / equity-only -> `stipend_status` = "unpaid", `stipend_monthly_inr` = 0.
   - Not stated, or only "Paid" / "Competitive" / "Best in industry" -> both null, `stipend_status` = "unlisted".
   - `stipend_raw`: the stipend wording exactly as written (null if none).
5. `is_india_or_remote`:
   - true: Remote (worldwide or India-friendly) or any Indian city/state (Bengaluru, Mumbai, Delhi NCR, Gurgaon, Noida, Hyderabad, Pune, Chennai, Kolkata, Ahmedabad, "India", "Pan India").
   - false: explicitly onsite outside India (US/EU/UK etc.) or requires non-Indian work authorization.
   - null: no location stated at all. Do NOT guess from the author's profile.
   `location`: the location text as written, or "Unspecified".
6. Application targets (`apply_via`, `target_email`, `form_url`, `other_apply_url`):
   - Check the body AND `comments_text` AND `extracted_links`. Forms are often in the first comment.
   - Google Forms match `docs.google.com/forms` or `forms.gle`. Emails anywhere in the text count.
   - Email and Google Form both present -> "both". Only "DM me"/"comment below" -> "dm_comment". Other application site -> "external_link".
7. `special_instructions`: required subject lines, projects/portfolio requests, custom questions, deadlines, PPO info, whether the link was in comments. Keep concise.
8. `company`: the hiring company/startup (from the text, or the author header if the author posts on behalf of their company). `role`: the role title.
9. `requirements_summary`: one line with required skills/stack/duration.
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

    def __init__(self, api_key: str, model: str = "gemini-3.5-flash", batch_size: int = 5) -> None:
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
