"""One-time interactive Google OAuth login to generate token.json for Sheets API."""

from backend.config import get_settings
from backend.sheets import load_google_credentials


def main() -> None:
    settings = get_settings()
    creds = load_google_credentials(
        credentials_path=settings.google_credentials_path,
        token_path=settings.google_token_path,
    )
    print(f"Google OAuth ready! Token saved to {settings.google_token_path} (valid={creds.valid}).")


if __name__ == "__main__":
    main()
