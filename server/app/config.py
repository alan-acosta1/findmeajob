"""Settings, read once from environment variables (see server/.env.example)."""
import os
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[2]  # the repository


@dataclass(frozen=True)
class Settings:
    database_url: str = field(default_factory=lambda: os.environ.get("DATABASE_URL", "postgresql://localhost/findmeajob"))
    # Where the site is reached, without a trailing slash. OAuth redirects come back to
    # {base_url}/auth/{provider}/callback, so register exactly that URL with GitHub and Google.
    base_url: str = field(default_factory=lambda: (os.environ.get("BASE_URL") or os.environ.get("RENDER_EXTERNAL_URL")  # Render sets this one itself
                                       or "http://localhost:8000").rstrip("/"))
    # Where the site's pages live when that's a different domain than this API, e.g.
    # https://alan-acosta1.github.io/findmeajob/ . Sign-in returns there, and that origin may call the API (CORS).
    # Leave empty when this server also serves the pages.
    frontend_url: str = field(default_factory=lambda: os.environ.get("FRONTEND_URL", "").strip())
    github_client_id: str = field(default_factory=lambda: os.environ.get("GITHUB_CLIENT_ID", ""))
    github_client_secret: str = field(default_factory=lambda: os.environ.get("GITHUB_CLIENT_SECRET", ""))
    google_client_id: str = field(default_factory=lambda: os.environ.get("GOOGLE_CLIENT_ID", ""))
    google_client_secret: str = field(default_factory=lambda: os.environ.get("GOOGLE_CLIENT_SECRET", ""))
    # Other host names the site answers to besides BASE_URL's, comma-separated (e.g. a custom domain).
    extra_hosts: tuple[str, ...] = field(default_factory=lambda: tuple(
        h.strip() for h in os.environ.get("ALLOWED_HOSTS", "").split(",") if h.strip()))
    session_days: int = field(default_factory=lambda: int(os.environ.get("SESSION_DAYS", "30")))
    web_dir: Path = field(default_factory=lambda: Path(os.environ.get("WEB_DIR", ROOT / "web")))

    @property
    def secure_cookies(self) -> bool:
        # Browsers drop Secure cookies on plain http://localhost in some cases, so only set it over https.
        return self.base_url.startswith("https://")

    @property
    def frontend_origin(self) -> str:
        if not self.frontend_url:
            return ""
        u = urlsplit(self.frontend_url)
        return f"{u.scheme}://{u.netloc}"

    def providers(self) -> list[str]:
        out = []
        if self.github_client_id and self.github_client_secret:
            out.append("github")
        if self.google_client_id and self.google_client_secret:
            out.append("google")
        return out


settings = Settings()
