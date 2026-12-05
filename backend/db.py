"""SQLite persistence layer for deduplication, audit state, and Google Sheets sync tracking."""

from contextlib import contextmanager
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import sqlite3
from typing import Iterator, Optional
from urllib.parse import urlparse

from backend.models import Bucket, ParsedPost, RawPost

MAX_PARSE_ATTEMPTS = 3


def utc_now_iso() -> str:
    """Return current UTC timestamp in ISO-8601 format."""
    return datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S")


def make_short_id(post_urn: str) -> str:
    """Generate a deterministic short ID from a LinkedIn post URN."""
    digest = hashlib.sha256(post_urn.encode("utf-8")).hexdigest()[:8]
    return f"gh-{digest}"


def normalize_email(email: Optional[str]) -> Optional[str]:
    """Normalize an email address for cross-post deduplication."""
    if not email:
        return None
    cleaned = email.strip().lower()
    return cleaned or None


def normalize_form_url(url: Optional[str]) -> Optional[str]:
    """Normalize a form URL by lowercasing scheme/host and dropping query parameters."""
    if not url:
        return None
    cleaned = url.strip()
    if not cleaned:
        return None
    parsed = urlparse(cleaned)
    if not parsed.scheme or not parsed.netloc:
        return cleaned.rstrip("/")
    # Preserve path case because Google Form IDs are case-sensitive.
    return f"{parsed.scheme.lower()}://{parsed.netloc.lower()}{parsed.path.rstrip('/')}"


class Database:
    """Lightweight SQLite store for GetHired posts and scan runs."""

    def __init__(self, db_path: Path) -> None:
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._init_schema()

    @contextmanager
    def _connect(self) -> Iterator[sqlite3.Connection]:
        conn = sqlite3.connect(self.db_path, timeout=15.0)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL;")
        try:
            yield conn
            conn.commit()
        finally:
            conn.close()

    def _init_schema(self) -> None:
        with self._connect() as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS posts (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    short_id TEXT UNIQUE NOT NULL,
                    post_urn TEXT UNIQUE NOT NULL,
                    post_url TEXT NOT NULL,
                    author TEXT DEFAULT '',
                    posted_age TEXT DEFAULT '',
                    body_text TEXT NOT NULL,
                    comments_json TEXT NOT NULL DEFAULT '[]',
                    links_json TEXT NOT NULL DEFAULT '[]',
                    query_tag TEXT DEFAULT '',
                    raw_scraped_at TEXT NOT NULL,
                    parsed_json TEXT,
                    bucket TEXT NOT NULL,
                    filter_reason TEXT DEFAULT '',
                    normalized_email TEXT,
                    normalized_form_url TEXT,
                    duplicate_target_of TEXT,
                    sheet_synced_at TEXT,
                    sheet_tab TEXT,
                    status TEXT NOT NULL DEFAULT 'New'
                );

                CREATE INDEX IF NOT EXISTS idx_posts_bucket_sync
                    ON posts(bucket, sheet_synced_at);
                CREATE INDEX IF NOT EXISTS idx_posts_norm_email
                    ON posts(normalized_email);
                CREATE INDEX IF NOT EXISTS idx_posts_norm_form
                    ON posts(normalized_form_url);

                CREATE TABLE IF NOT EXISTS runs (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    started_at TEXT NOT NULL,
                    source TEXT DEFAULT '',
                    received_count INTEGER NOT NULL DEFAULT 0,
                    new_count INTEGER NOT NULL DEFAULT 0,
                    matched_count INTEGER NOT NULL DEFAULT 0,
                    review_count INTEGER NOT NULL DEFAULT 0,
                    filtered_count INTEGER NOT NULL DEFAULT 0,
                    parse_error_count INTEGER NOT NULL DEFAULT 0,
                    synced_count INTEGER NOT NULL DEFAULT 0,
                    errors TEXT DEFAULT ''
                );
                """
            )
            self._add_missing_columns(
                conn,
                "posts",
                {
                    "author_url": "TEXT DEFAULT ''",
                    "post_link_kind": "TEXT DEFAULT 'post'",
                    "parse_attempts": "INTEGER NOT NULL DEFAULT 0",
                },
            )
            self._add_missing_columns(conn, "runs", {"prefiltered_count": "INTEGER NOT NULL DEFAULT 0"})

    @staticmethod
    def _add_missing_columns(conn: sqlite3.Connection, table: str, columns: dict[str, str]) -> None:
        existing = {row["name"] for row in conn.execute(f"PRAGMA table_info({table})").fetchall()}
        for name, ddl in columns.items():
            if name not in existing:
                conn.execute(f"ALTER TABLE {table} ADD COLUMN {name} {ddl}")

    def _done_keys(self, conn: sqlite3.Connection, keys: list[str]) -> set[str]:
        """Keys already fully processed. Parse errors are retried up to MAX_PARSE_ATTEMPTS times."""
        if not keys:
            return set()
        placeholders = ",".join("?" for _ in keys)
        rows = conn.execute(
            f"""
            SELECT post_urn FROM posts
            WHERE post_urn IN ({placeholders})
              AND (bucket != 'parse_error' OR parse_attempts >= ?)
            """,
            [*keys, MAX_PARSE_ATTEMPTS],
        ).fetchall()
        return {row["post_urn"] for row in rows}

    def seen_keys(self, keys: list[str]) -> list[str]:
        """Return which of the given post keys were already processed."""
        unique = list(dict.fromkeys(k for k in keys if k))
        with self._connect() as conn:
            done = self._done_keys(conn, unique)
        return [k for k in unique if k in done]

    def filter_unseen_posts(self, posts: list[RawPost]) -> list[RawPost]:
        """Return only posts not yet recorded in SQLite (also deduplicating within batch)."""
        if not posts:
            return []

        seen_in_batch: set[str] = set()
        deduped_batch: list[RawPost] = []
        for post in posts:
            if post.post_urn not in seen_in_batch:
                seen_in_batch.add(post.post_urn)
                deduped_batch.append(post)

        urns = [p.post_urn for p in deduped_batch]
        with self._connect() as conn:
            existing_urns = self._done_keys(conn, urns)
        return [p for p in deduped_batch if p.post_urn not in existing_urns]

    def find_duplicate_target(
        self,
        email: Optional[str],
        form_url: Optional[str],
        exclude_urn: str,
    ) -> Optional[str]:
        """Return short_id of an earlier post sharing the same email or form URL."""
        norm_email = normalize_email(email)
        norm_form = normalize_form_url(form_url)
        if not norm_email and not norm_form:
            return None

        clauses: list[str] = []
        params: list[str] = [exclude_urn]
        if norm_email:
            clauses.append("normalized_email = ?")
            params.append(norm_email)
        if norm_form:
            clauses.append("normalized_form_url = ?")
            params.append(norm_form)

        query = (
            "SELECT short_id FROM posts "
            f"WHERE post_urn != ? AND ({' OR '.join(clauses)}) "
            "ORDER BY id ASC LIMIT 1"
        )
        with self._connect() as conn:
            row = conn.execute(query, params).fetchone()
        return row["short_id"] if row else None

    def save_processed_post(
        self,
        raw: RawPost,
        parsed: Optional[ParsedPost],
        bucket: Bucket,
        filter_reason: str,
        duplicate_target_of: Optional[str] = None,
    ) -> str:
        """Persist a processed post and return its short_id."""
        short_id = make_short_id(raw.post_urn)
        norm_email = normalize_email(parsed.target_email) if parsed else None
        norm_form = normalize_form_url(parsed.form_url) if parsed else None
        parsed_json = parsed.model_dump_json() if parsed else None

        with self._connect() as conn:
            conn.execute(
                """
                INSERT INTO posts (
                    short_id, post_urn, post_url, author, posted_age,
                    body_text, comments_json, links_json, query_tag,
                    raw_scraped_at, parsed_json, bucket, filter_reason,
                    normalized_email, normalized_form_url, duplicate_target_of,
                    author_url, post_link_kind, parse_attempts
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(post_urn) DO UPDATE SET
                    post_url = excluded.post_url,
                    author = excluded.author,
                    body_text = excluded.body_text,
                    comments_json = excluded.comments_json,
                    links_json = excluded.links_json,
                    parsed_json = excluded.parsed_json,
                    bucket = excluded.bucket,
                    filter_reason = excluded.filter_reason,
                    normalized_email = excluded.normalized_email,
                    normalized_form_url = excluded.normalized_form_url,
                    duplicate_target_of = excluded.duplicate_target_of,
                    author_url = excluded.author_url,
                    post_link_kind = excluded.post_link_kind,
                    parse_attempts = posts.parse_attempts + excluded.parse_attempts
                WHERE posts.sheet_synced_at IS NULL
                """,
                (
                    short_id,
                    raw.post_urn,
                    raw.post_url,
                    raw.author,
                    raw.posted_age,
                    raw.body_text,
                    json.dumps(raw.comments_text, ensure_ascii=False),
                    json.dumps(raw.extracted_links, ensure_ascii=False),
                    raw.query_tag,
                    utc_now_iso(),
                    parsed_json,
                    bucket,
                    filter_reason,
                    norm_email,
                    norm_form,
                    duplicate_target_of,
                    raw.author_url,
                    raw.post_link_kind,
                    1 if bucket == "parse_error" else 0,
                ),
            )
        return short_id

    def get_posts_for_reprocess(self, buckets: list[str], limit: int) -> list[RawPost]:
        """Load stored raw posts in the given buckets so they can be evaluated again."""
        if not buckets:
            return []
        placeholders = ",".join("?" for _ in buckets)
        with self._connect() as conn:
            rows = conn.execute(
                f"""
                SELECT * FROM posts
                WHERE bucket IN ({placeholders}) AND sheet_synced_at IS NULL
                ORDER BY id DESC LIMIT ?
                """,
                [*buckets, limit],
            ).fetchall()
        return [
            RawPost(
                post_urn=row["post_urn"],
                post_url=row["post_url"],
                post_link_kind=row["post_link_kind"] or "post",
                author=row["author"] or "",
                author_url=row["author_url"] or "",
                posted_age=row["posted_age"] or "",
                body_text=row["body_text"],
                comments_text=json.loads(row["comments_json"] or "[]"),
                extracted_links=json.loads(row["links_json"] or "[]"),
                query_tag=row["query_tag"] or "",
            )
            for row in rows
        ]

    def get_query_stats(self) -> dict[str, dict]:
        """Posts found and qualified per source (feed or search query tag)."""
        with self._connect() as conn:
            rows = conn.execute(
                """
                SELECT COALESCE(NULLIF(query_tag, ''), 'unknown') AS tag,
                       COUNT(*) AS posts,
                       SUM(bucket = 'matched_40k') AS matched,
                       SUM(bucket = 'review_unlisted') AS review,
                       SUM(bucket = 'prefiltered') AS prefiltered,
                       MAX(raw_scraped_at) AS last_seen
                FROM posts GROUP BY tag
                """
            ).fetchall()
        return {
            row["tag"]: {
                "posts": row["posts"],
                "matched": row["matched"] or 0,
                "review": row["review"] or 0,
                "prefiltered": row["prefiltered"] or 0,
                "last_seen": row["last_seen"],
            }
            for row in rows
        }

    def get_top_authors(self, limit: int = 100) -> list[dict]:
        """Authors whose posts reached Matched/Review: good accounts to follow."""
        with self._connect() as conn:
            rows = conn.execute(
                """
                SELECT author, MAX(author_url) AS author_url,
                       SUM(bucket = 'matched_40k') AS matched,
                       SUM(bucket = 'review_unlisted') AS review,
                       MAX(raw_scraped_at) AS last_seen
                FROM posts
                WHERE bucket IN ('matched_40k', 'review_unlisted') AND author != ''
                GROUP BY author
                ORDER BY matched DESC, review DESC, last_seen DESC
                LIMIT ?
                """,
                [limit],
            ).fetchall()
        return [dict(r) for r in rows]

    def get_unsynced_sheet_rows(self) -> list[dict]:
        """Fetch qualified posts (matched_40k or review_unlisted) not yet synced to Sheets."""
        with self._connect() as conn:
            rows = conn.execute(
                """
                SELECT * FROM posts
                WHERE bucket IN ('matched_40k', 'review_unlisted')
                  AND sheet_synced_at IS NULL
                ORDER BY id ASC
                """
            ).fetchall()
        return [dict(row) for row in rows]

    def mark_sheet_synced(self, short_ids: list[str], tab_name: str) -> None:
        """Mark synced rows with timestamp and destination sheet tab."""
        if not short_ids:
            return
        placeholders = ",".join("?" for _ in short_ids)
        now = utc_now_iso()
        with self._connect() as conn:
            conn.execute(
                f"""
                UPDATE posts
                SET sheet_synced_at = ?, sheet_tab = ?
                WHERE short_id IN ({placeholders})
                """,
                [now, tab_name, *short_ids],
            )

    def record_run(
        self,
        *,
        source: str,
        received_count: int,
        new_count: int,
        matched_count: int,
        review_count: int,
        filtered_count: int,
        parse_error_count: int,
        synced_count: int,
        errors: str = "",
        prefiltered_count: int = 0,
    ) -> None:
        """Log summary metrics for an ingestion run."""
        with self._connect() as conn:
            conn.execute(
                """
                INSERT INTO runs (
                    started_at, source, received_count, new_count,
                    matched_count, review_count, filtered_count,
                    parse_error_count, synced_count, errors, prefiltered_count
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    utc_now_iso(),
                    source,
                    received_count,
                    new_count,
                    matched_count,
                    review_count,
                    filtered_count,
                    parse_error_count,
                    synced_count,
                    errors,
                    prefiltered_count,
                ),
            )

    def get_stats(self) -> dict:
        """Return aggregate counts and recent runs for diagnostics."""
        with self._connect() as conn:
            bucket_rows = conn.execute(
                "SELECT bucket, COUNT(*) AS cnt FROM posts GROUP BY bucket"
            ).fetchall()
            unsynced_row = conn.execute(
                """
                SELECT COUNT(*) AS cnt FROM posts
                WHERE bucket IN ('matched_40k', 'review_unlisted')
                  AND sheet_synced_at IS NULL
                """
            ).fetchone()
            recent_runs = conn.execute(
                "SELECT * FROM runs ORDER BY id DESC LIMIT 10"
            ).fetchall()

        counts = {row["bucket"]: row["cnt"] for row in bucket_rows}
        return {
            "total_posts": sum(counts.values()),
            "counts_by_bucket": counts,
            "unsynced_qualified": unsynced_row["cnt"] if unsynced_row else 0,
            "recent_runs": [dict(r) for r in recent_runs],
        }
