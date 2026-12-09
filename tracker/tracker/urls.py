from django.contrib import admin
from django.urls import path, re_path

from core_tracker.views import healthz, serve_spa

urlpatterns = [
    path("healthz", healthz, name="healthz"),
    path("healthz/", healthz, name="healthz-slash"),
    path("admin/", admin.site.urls),
    path("", serve_spa, name="spa-root"),
    re_path(r"^(?!ws/|admin/|healthz)(?P<asset_path>.*)$", serve_spa, name="spa-assets"),
]
