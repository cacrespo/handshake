"""
Django settings for tracker project.

Configured via environment variables for production hardening (Issue #60 & #20)
while preserving zero-configuration local development defaults.
"""

import os
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent


def _parse_csv_env(name: str, default: list[str] | None = None) -> list[str]:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return list(default) if default else []
    return [item.strip() for item in raw.split(",") if item.strip()]


SECRET_KEY = os.environ.get(
    "DJANGO_SECRET_KEY",
    "django-insecure-s*w14&kfv!u8mis&$41z5*%qkit2xb#mfl5_lgl_##o@!=2c7(",
)

DEBUG = os.environ.get("DJANGO_DEBUG", "true").lower() in ("1", "true", "yes")

ALLOWED_HOSTS = _parse_csv_env(
    "ALLOWED_HOSTS",
    default=["localhost", "127.0.0.1", "testserver", "handshake.cacrespo.xyz"],
)

# Application definition

INSTALLED_APPS = [
    "daphne",
    "channels",
    "corsheaders",
    "django.contrib.admin",
    "django.contrib.auth",
    "django.contrib.contenttypes",
    "django.contrib.sessions",
    "django.contrib.messages",
    "django.contrib.staticfiles",
    "core_tracker",
]

MIDDLEWARE = [
    "corsheaders.middleware.CorsMiddleware",
    "django.middleware.security.SecurityMiddleware",
    "django.contrib.sessions.middleware.SessionMiddleware",
    "django.middleware.common.CommonMiddleware",
    "django.middleware.csrf.CsrfViewMiddleware",
    "django.contrib.auth.middleware.AuthenticationMiddleware",
    "django.contrib.messages.middleware.MessageMiddleware",
    "django.middleware.clickjacking.XFrameOptionsMiddleware",
]

ROOT_URLCONF = "tracker.urls"

TEMPLATES = [
    {
        "BACKEND": "django.template.backends.django.DjangoTemplates",
        "DIRS": [],
        "APP_DIRS": True,
        "OPTIONS": {
            "context_processors": [
                "django.template.context_processors.request",
                "django.contrib.auth.context_processors.auth",
                "django.contrib.messages.context_processors.messages",
            ],
        },
    },
]

WSGI_APPLICATION = "tracker.wsgi.application"
ASGI_APPLICATION = "tracker.asgi.application"

# Origin & CORS policy (Issue #60)
# When ALLOWED_ORIGINS is configured (comma-separated, e.g.
# "https://handshake.cacrespo.xyz,https://hurlingham.xyz"), both HTTP CORS and
# WebSocket Origin headers are strictly validated against this list.
# When empty (default in local development), all origins are permitted.
TRACKER_ALLOWED_ORIGINS = _parse_csv_env("ALLOWED_ORIGINS")
if TRACKER_ALLOWED_ORIGINS:
    CORS_ALLOW_ALL_ORIGINS = False
    CORS_ALLOWED_ORIGINS = TRACKER_ALLOWED_ORIGINS
else:
    CORS_ALLOW_ALL_ORIGINS = True
    CORS_ALLOWED_ORIGINS = []

# Operational hardening parameters (Issue #60)
TRACKER_MAX_PAYLOAD_BYTES = int(os.environ.get("TRACKER_MAX_PAYLOAD_BYTES", str(64 * 1024)))
TRACKER_MAX_CELLS = int(os.environ.get("TRACKER_MAX_CELLS", "9"))
TRACKER_REGISTER_RATE_LIMIT = int(os.environ.get("TRACKER_REGISTER_RATE_LIMIT", "15"))
TRACKER_SIGNAL_RATE_LIMIT = int(os.environ.get("TRACKER_SIGNAL_RATE_LIMIT", "120"))
TRACKER_RATE_WINDOW_SECONDS = int(os.environ.get("TRACKER_RATE_WINDOW_SECONDS", "60"))

CHANNEL_LAYERS = {
    "default": {
        "BACKEND": "channels.layers.InMemoryChannelLayer",
    },
}

DEFAULT_AUTO_FIELD = "django.db.models.BigAutoField"

# Ephemeral sqlite store for ActivePeer registry (no messages or user accounts persisted — Invariant 3)
DATABASES = {
    "default": {
        "ENGINE": "django.db.backends.sqlite3",
        "NAME": os.environ.get("TRACKER_DB_PATH", str(BASE_DIR / "db.sqlite3")),
    }
}

AUTH_PASSWORD_VALIDATORS = [
    {"NAME": "django.contrib.auth.password_validation.UserAttributeSimilarityValidator"},
    {"NAME": "django.contrib.auth.password_validation.MinimumLengthValidator"},
    {"NAME": "django.contrib.auth.password_validation.CommonPasswordValidator"},
    {"NAME": "django.contrib.auth.password_validation.NumericPasswordValidator"},
]

LANGUAGE_CODE = "en-us"
TIME_ZONE = "UTC"
USE_I18N = True
USE_TZ = True

STATIC_URL = "static/"
STATIC_ROOT = BASE_DIR / "staticfiles"

# Compiled frontend SPA bundle directory served by Daphne in production containers (Issue #20)
WEB_DIST_DIR = Path(
    os.environ.get("HANDSHAKE_WEB_DIST_DIR", str(BASE_DIR.parent / "web" / "dist"))
)
