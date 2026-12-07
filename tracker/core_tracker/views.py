import mimetypes
from pathlib import Path

from django.conf import settings
from django.http import FileResponse, Http404, JsonResponse

from core_tracker.consumers import get_tracker_metrics


def healthz(request):
    """Lightweight operational health endpoint returning anonymous ephemeral metrics (no PII)."""
    metrics = get_tracker_metrics()
    return JsonResponse(
        {
            "status": "ok",
            "service": "handshake-space-time-tracker",
            "active_peers": metrics["active_peers"],
            "active_rooms": metrics["active_rooms"],
            "uptime_seconds": metrics["uptime_seconds"],
        }
    )


def serve_spa(request, asset_path: str = ""):
    """Serves compiled Vite frontend assets and index.html SPA fallback in production containers."""
    dist_dir = Path(getattr(settings, "WEB_DIST_DIR", "")).resolve()
    index_file = dist_dir / "index.html"

    if not index_file.is_file():
        return JsonResponse(
            {
                "service": "handshake-space-time-tracker",
                "status": "ok",
                "websocket": "/ws/tracker/",
                "healthz": "/healthz",
            }
        )

    clean_rel = asset_path.lstrip("/")
    if clean_rel:
        candidate = (dist_dir / clean_rel).resolve()
        # Prevent path traversal outside WEB_DIST_DIR
        if not candidate.is_relative_to(dist_dir):
            raise Http404("Not found")
        if candidate.is_file():
            content_type, _ = mimetypes.guess_type(str(candidate))
            resp = FileResponse(
                candidate.open("rb"),
                content_type=content_type or "application/octet-stream",
            )
            if clean_rel.startswith("assets/"):
                resp["Cache-Control"] = "public, max-age=31536000, immutable"
            return resp
        # Missing asset extension should 404 rather than return HTML
        if "." in Path(clean_rel).name:
            raise Http404("Asset not found")

    resp = FileResponse(index_file.open("rb"), content_type="text/html; charset=utf-8")
    resp["Cache-Control"] = "no-cache"
    return resp
