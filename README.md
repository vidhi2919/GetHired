# GetHired — Version 1 (LinkedIn Collector + Gemini Parser + Google Sheets)

V1 collects LinkedIn hiring posts through your **everyday Chrome session** (no LinkedIn password stored anywhere), parses and filters them via **Gemini API**, deduplicates in **SQLite**, and pushes matching internships to **Google Sheets**.

## Target Criteria (V1)
- **Roles:** SWE, FDE, ML, GenAI internships (`intern` / `both` / `unclear`)
- **Location:** Any city in India or Remote
- **Stipend Routing:**
  - Explicit `>= ₹40,000/month` → **`Matched (40k+)`** tab
  - Stipend unlisted / "Paid" / "Competitive" → **`Review (Unlisted Stipend)`** tab
  - Explicit `< ₹40,000/month`, unpaid, FTE-only, or non-India onsite → filtered out in SQLite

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
4. Pin **GetHired** and click it:
   - Verify the pill says **Backend Ready**.
   - Click **Run Scan Now** to test a manual scan, or toggle **Auto-Schedule** ON (~6h jittered runs during 08:00–23:30).

---

## Running Tests
```bash
pytest
```
