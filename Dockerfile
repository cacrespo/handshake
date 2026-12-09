# =============================================================================
# Handshake Production Multi-Stage Image (Issue #20)
# Stage 1: Build Vite/React Web Client
# Stage 2: Python 3.13 + uv + Django Channels / Daphne ASGI Server
# =============================================================================

# --- Stage 1: Frontend Build ---
FROM node:22-alpine AS frontend-builder

WORKDIR /app/web
COPY web/package.json web/package-lock.json ./
RUN npm ci

COPY web/ ./
ARG VITE_TRACKER_URL=""
ENV VITE_TRACKER_URL=${VITE_TRACKER_URL}
RUN npm run build

# --- Stage 2: Backend / ASGI Runtime ---
FROM python:3.13-slim AS runtime

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    DJANGO_DEBUG=false \
    DJANGO_SETTINGS_MODULE=tracker.settings \
    PYTHONPATH=/app/tracker:/app/src \
    HANDSHAKE_WEB_DIST_DIR=/app/web/dist \
    TRACKER_DB_PATH=/tmp/tracker_ephemeral.sqlite3

WORKDIR /app

# Install uv for deterministic Python dependency installation
COPY --from=ghcr.io/astral-sh/uv:0.6.14 /uv /usr/local/bin/uv

COPY pyproject.toml uv.lock README.md ./
RUN uv sync --frozen --no-dev --no-install-project

COPY src/ ./src/
COPY tracker/ ./tracker/
COPY --from=frontend-builder /app/web/dist ./web/dist

# Ensure ephemeral SQLite schema exists at build/boot (zero messages or accounts stored — Invariant 3)
RUN uv run python tracker/manage.py migrate --noinput

EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD python3 -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/healthz', timeout=3)" || exit 1

CMD ["sh", "-c", "uv run --no-sync python tracker/manage.py migrate --noinput && exec uv run --no-sync daphne -b 0.0.0.0 -p 8000 tracker.asgi:application"]
