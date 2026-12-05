"""Google Sheets OAuth 2.0 client and idempotent upsert sync."""

import logging
from pathlib import Path
from typing import Optional

from google.auth.transport.requests import Request
from google.oauth2.credentials import Credentials
from google_auth_oauthlib.flow import InstalledAppFlow
from googleapiclient.discovery import build

from backend.db import Database
from backend.models import ParsedPost

logger = logging.getLogger(__name__)

SCOPES = ["https://www.googleapis.com/auth/spreadsheets"]

TAB_MATCHED = "Matched (40k+)"
TAB_REVIEW = "Review (Unlisted Stipend)"
TAB_FOLLOW = "Follow these"
FOLLOW_HEADERS = ["Author", "Profile", "Matched posts", "Review posts", "Last seen"]

SHEET_HEADERS = [
    "ID",
    "Found At",
    "Company",
    "Role",
    "Stipend",
    "Location",
    "Apply Via",
    "Target (Email / Form)",
    "Status",
    "Special Instructions / Notes",
    "Post Link",
    "Requirements",
]

BUCKET_TO_TAB = {
    "matched_40k": TAB_MATCHED,
    "review_unlisted": TAB_REVIEW,
}

STATUS_OPTIONS = ["New", "Draft Requested", "Applied", "Skipped"]


def load_google_credentials(credentials_path: Path, token_path: Path) -> Credentials:
    """Load cached OAuth credentials, refreshing if expired."""
    creds: Optional[Credentials] = None
    if token_path.exists():
        creds = Credentials.from_authorized_user_file(str(token_path), SCOPES)

    if creds and creds.valid:
        return creds

    if creds and creds.expired and creds.refresh_token:
        creds.refresh(Request())
        token_path.write_text(creds.to_json(), encoding="utf-8")
        return creds

    if not credentials_path.exists():
        raise FileNotFoundError(
            f"Missing Google OAuth client file at '{credentials_path}'. "
            "Download Desktop App OAuth JSON from Google Cloud Console."
        )

    flow = InstalledAppFlow.from_client_secrets_file(str(credentials_path), SCOPES)
    creds = flow.run_local_server(port=0)
    token_path.write_text(creds.to_json(), encoding="utf-8")
    return creds


def format_stipend_cell(parsed: ParsedPost) -> str:
    """Format stipend nicely for Google Sheets display."""
    low, high = parsed.stipend_monthly_inr, parsed.stipend_monthly_inr_max
    if low and high and high != low:
        base = f"₹{low:,}–₹{high:,}/mo"
    elif high and not low:
        base = f"Up to ₹{high:,}/mo"
    else:
        base = f"₹{low:,}/mo" if low is not None else ""
    if base:
        if parsed.stipend_raw and parsed.stipend_raw.lower() not in base.lower():
            return f"{base} ({parsed.stipend_raw})"
        return base
    return parsed.stipend_raw or "Unlisted"


def format_target_cell(parsed: ParsedPost) -> str:
    """Combine extracted email/form/external application targets cleanly."""
    parts: list[str] = []
    if parsed.target_email:
        parts.append(parsed.target_email)
    if parsed.form_url:
        parts.append(parsed.form_url)
    if parsed.other_apply_url and parsed.other_apply_url not in parts:
        parts.append(parsed.other_apply_url)
    return " | ".join(parts) if parts else "Check post / DM"


def post_opening_line(body_text: str, max_len: int = 90) -> str:
    """First substantial line of a post, used to find it on the author's activity page."""
    for line in body_text.splitlines():
        line = line.strip()
        if len(line) >= 25:
            return line if len(line) <= max_len else line[: max_len - 1] + "…"
    return body_text.strip()[:max_len]


def build_sheet_row(db_row: dict) -> list[str]:
    """Convert a SQLite row + parsed_json into a Google Sheets row array."""
    parsed = ParsedPost.model_validate_json(db_row["parsed_json"])
    notes_parts: list[str] = []
    if db_row.get("duplicate_target_of"):
        notes_parts.append(f"Possible repost of {db_row['duplicate_target_of']}")
    if parsed.special_instructions:
        notes_parts.append(parsed.special_instructions)
    if db_row.get("post_link_kind") == "author_activity":
        opening = post_opening_line(db_row.get("body_text") or "")
        if opening:
            notes_parts.append(f'Link opens the author\'s posts; find the one starting: "{opening}"')

    found_at = (db_row.get("raw_scraped_at") or "")[:16]
    return [
        db_row["short_id"],
        found_at,
        parsed.company,
        parsed.role,
        format_stipend_cell(parsed),
        parsed.location,
        parsed.apply_via,
        format_target_cell(parsed),
        db_row.get("status") or "New",
        " | ".join(notes_parts),
        db_row["post_url"],
        parsed.requirements_summary,
    ]


class SheetsSyncer:
    """Syncs qualified rows from SQLite into the two Google Sheets tabs."""

    def __init__(self, spreadsheet_id: str, credentials_path: Path, token_path: Path) -> None:
        if not spreadsheet_id:
            raise ValueError("GOOGLE_SPREADSHEET_ID is not configured.")
        self.spreadsheet_id = spreadsheet_id
        creds = load_google_credentials(credentials_path, token_path)
        self.service = build("sheets", "v4", credentials=creds, cache_discovery=False)

    def _ensure_tabs_and_headers(self) -> None:
        meta = self.service.spreadsheets().get(spreadsheetId=self.spreadsheet_id).execute()
        existing_tabs = {
            sheet["properties"]["title"]: sheet["properties"]["sheetId"]
            for sheet in meta.get("sheets", [])
        }

        requests: list[dict] = []
        for title in (TAB_MATCHED, TAB_REVIEW, TAB_FOLLOW):
            if title not in existing_tabs:
                requests.append({"addSheet": {"properties": {"title": title}}})

        if requests:
            resp = (
                self.service.spreadsheets()
                .batchUpdate(spreadsheetId=self.spreadsheet_id, body={"requests": requests})
                .execute()
            )
            for reply in resp.get("replies", []):
                props = reply.get("addSheet", {}).get("properties")
                if props:
                    existing_tabs[props["title"]] = props["sheetId"]

        for title in (TAB_MATCHED, TAB_REVIEW):
            header_resp = (
                self.service.spreadsheets()
                .values()
                .get(spreadsheetId=self.spreadsheet_id, range=f"'{title}'!A1:L1")
                .execute()
            )
            current_headers = header_resp.get("values", [[]])[0] if header_resp.get("values") else []
            if current_headers != SHEET_HEADERS:
                self.service.spreadsheets().values().update(
                    spreadsheetId=self.spreadsheet_id,
                    range=f"'{title}'!A1:L1",
                    valueInputOption="RAW",
                    body={"values": [SHEET_HEADERS]},
                ).execute()
                self._apply_sheet_formatting(existing_tabs[title])

    def _apply_sheet_formatting(self, sheet_id: int) -> None:
        """Freeze header row, bold headers, and add Status dropdown validation."""
        requests = [
            {
                "updateSheetProperties": {
                    "properties": {"sheetId": sheet_id, "gridProperties": {"frozenRowCount": 1}},
                    "fields": "gridProperties.frozenRowCount",
                }
            },
            {
                "repeatCell": {
                    "range": {"sheetId": sheet_id, "startRowIndex": 0, "endRowIndex": 1},
                    "cell": {"userEnteredFormat": {"textFormat": {"bold": True}}},
                    "fields": "userEnteredFormat.textFormat.bold",
                }
            },
            {
                "setDataValidation": {
                    "range": {
                        "sheetId": sheet_id,
                        "startRowIndex": 1,
                        "endRowIndex": 2000,
                        "startColumnIndex": 8,
                        "endColumnIndex": 9,
                    },
                    "rule": {
                        "condition": {
                            "type": "ONE_OF_LIST",
                            "values": [{"userEnteredValue": opt} for opt in STATUS_OPTIONS],
                        },
                        "showCustomUi": True,
                        "strict": False,
                    },
                }
            },
        ]
        self.service.spreadsheets().batchUpdate(
            spreadsheetId=self.spreadsheet_id, body={"requests": requests}
        ).execute()

    def _get_existing_ids(self, tab_name: str) -> set[str]:
        resp = (
            self.service.spreadsheets()
            .values()
            .get(spreadsheetId=self.spreadsheet_id, range=f"'{tab_name}'!A2:A")
            .execute()
        )
        return {row[0] for row in resp.get("values", []) if row}

    def sync_pending(self, db: Database) -> int:
        """Append unsynced qualified rows to their respective Google Sheet tabs."""
        pending = db.get_unsynced_sheet_rows()
        if not pending:
            return 0

        self._ensure_tabs_and_headers()

        grouped: dict[str, list[dict]] = {TAB_MATCHED: [], TAB_REVIEW: []}
        for row in pending:
            tab_name = BUCKET_TO_TAB.get(row["bucket"])
            if tab_name:
                grouped[tab_name].append(row)

        total_appended = 0
        for tab_name, rows in grouped.items():
            if not rows:
                continue
            existing_ids = self._get_existing_ids(tab_name)
            to_append: list[list[str]] = []
            synced_ids: list[str] = []

            for row in rows:
                short_id = row["short_id"]
                synced_ids.append(short_id)
                if short_id not in existing_ids:
                    to_append.append(build_sheet_row(row))

            if to_append:
                self.service.spreadsheets().values().append(
                    spreadsheetId=self.spreadsheet_id,
                    range=f"'{tab_name}'!A:L",
                    valueInputOption="USER_ENTERED",
                    insertDataOption="INSERT_ROWS",
                    body={"values": to_append},
                ).execute()
                total_appended += len(to_append)

            db.mark_sheet_synced(synced_ids, tab_name)

        if total_appended:
            self._write_follow_tab(db)
        return total_appended

    def _write_follow_tab(self, db: Database) -> None:
        """Rewrite the 'Follow these' tab: authors whose posts qualified, best first."""
        authors = db.get_top_authors(limit=200)
        rows = [FOLLOW_HEADERS] + [
            [
                a["author"],
                a.get("author_url") or "",
                a.get("matched") or 0,
                a.get("review") or 0,
                (a.get("last_seen") or "")[:16],
            ]
            for a in authors
        ]
        values = self.service.spreadsheets().values()
        values.clear(spreadsheetId=self.spreadsheet_id, range=f"'{TAB_FOLLOW}'!A:E").execute()
        values.update(
            spreadsheetId=self.spreadsheet_id,
            range=f"'{TAB_FOLLOW}'!A1",
            valueInputOption="RAW",
            body={"values": rows},
        ).execute()
