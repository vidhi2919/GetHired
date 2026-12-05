# GetHired — Version 1.1 (LinkedIn Collector + Gemini Parser + Google Sheets)

V1 collects LinkedIn hiring posts through your **everyday Chrome session** (no LinkedIn password stored anywhere), parses and filters them via **Gemini API**, deduplicates in **SQLite**, and pushes matching internships to **Google Sheets**.

## Target Criteria
- **Roles:** SWE, FDE, ML, GenAI internships (`intern` / `both` / `unclear`)
- **Location:** Any city in India or Remote
- **Routing** (only clear failures are dropped; anything uncertain goes to Review):
  - Explicit stipend `>= ₹40,000/month`, location known → **`Matched (40k+)`**
  - Stipend unlisted / "Paid" / "Competitive", a range that reaches ₹40k (e.g. 30k–50k), location not stated, or a technical-sounding role Gemini labelled "OtherTech" → **`Review (Unlisted Stipend)`**
  - Explicit stipend `< ₹40,000/month` (whole range below), unpaid, FTE-only, non-tech, or onsite outside India → filtered out (kept in SQLite)
  - Posts with no internship or hiring wording at all are rejected locally **before** Gemini (`prefiltered`), to save quota
- **Follow these** tab: authors whose posts reached Matched/Review, best first. Following them makes your feed better.

---

## Setup Guide

### 1. Python Environment
```bash
cd /Users/vidhiarora/Downloads/GetHired
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
```

### 2. Environment Variables (`.env`)
```bash
cp .env.example .env
```
Fill in:
- `GEMINI_API_KEY`: Create one for free in [Google AI Studio](https://aistudio.google.com/).
- `GOOGLE_SPREADSHEET_ID`: Create a blank Google Sheet and copy the ID from its URL (`https://docs.google.com/spreadsheets/d/<SPREADSHEET_ID>/edit`).

### 3. Google Cloud OAuth (`credentials.json`)
1. Go to [Google Cloud Console](https://console.cloud.google.com/) and create/select a project.
2. Enable the **Google Sheets API**.
3. Configure **OAuth consent screen** (External → add your own Gmail under **Test users**).
4. Create **Credentials → OAuth client ID → Desktop app**, download the JSON, and save it as `credentials.json` in the project root.
5. Run the one-time auth script to generate `token.json`:
```bash
python3 -m backend.scripts.auth_google
```

### 4. Start the Local Backend
Run manually:
```bash
uvicorn backend.main:app --host 127.0.0.1 --port 8765
```
Or install the macOS background service (auto-starts on login):
```bash
chmod +x scripts/install_launchd.sh scripts/uninstall_launchd.sh
./scripts/install_launchd.sh
```

### 5. Load the Chrome Extension
1. Open `chrome://extensions` in your everyday Chrome (already logged into LinkedIn).
2. Enable **Developer mode** (top right).
3. Click **Load unpacked** and select `/Users/vidhiarora/Downloads/GetHired/extension`.
4. Pin **GetHired** and click it. The pill should say **Backend Ready**.
5. Click **Run session now** to try one session, or turn on **Auto sessions**.

> If you used an older version, set `GEMINI_MODEL=gemini-3.5-flash` and `GEMINI_BATCH_SIZE=5` in your `.env`.

---

## How sessions work

A session opens a **small LinkedIn window (500px wide) at the right edge of your screen** and:
1. Scrolls your **home feed** for 6–10 minutes at human pace, clicking LinkedIn's own **"Load more"**.
2. Runs **1–2 keyword searches** (2–3.5 minutes each) from a list of short queries (`SEARCH_QUERIES` in `extension/background.js`). Queries that produced Matched/Review posts before are picked more often.
3. Closes the window. Matched/Review rows appear in the Sheet as they are found, and the extension icon shows a badge with the number of new Matched posts.

**Keep part of the window visible.** LinkedIn only loads posts in a window that is on screen. Use Chrome **maximized** (Option-click the green button), not macOS full screen, and leave the strip visible, or move it to a second monitor (it remembers where you put it). While it is covered the session pauses; covered for 3 minutes, it ends and retries in 30–50 minutes.

**Limits & safety**
- Auto sessions: 3–5 per day at random times between 08:00 and 23:30, 100–200 minutes apart. Never at night.
- At most 1,000 posts, 5 automatic sessions and 6 searches per day.
- A part of a session stops early once ~15 posts in a row were already processed (nothing new left).
- Any LinkedIn login/security-check page stops everything and turns Auto sessions off (circuit breaker). Check LinkedIn yourself, then click **Reset Circuit Breaker**.
- No comments are opened and nothing is ever posted, liked or sent. The only clicks are LinkedIn's "Load more" and a post's own "…more" (only on posts that look like hiring posts).

**Post links.** LinkedIn's current feed has no post links in the page, so when none is found the **Post Link** column opens the author's recent posts, and **Notes** shows the post's first line to find it quickly.

## Useful backend endpoints
- `GET /stats`: counts per bucket and recent runs.
- `GET /stats/queries`: posts found and qualified per source (feed / each search query).
- `POST /reprocess` with `{"buckets": ["prefiltered", "filtered_out", "parse_error"]}`: re-run the prefilter, Gemini and routing on stored posts after the rules change. Failed Gemini parses are also retried automatically (up to 3 times) when the post is seen again.

```bash
sqlite3 data/gethired.db "SELECT bucket, filter_reason, COUNT(*) FROM posts GROUP BY 1,2 ORDER BY 3 DESC;"
```

---

## Running Tests
```bash
pytest
```
