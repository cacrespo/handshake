from django.http import JsonResponse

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
