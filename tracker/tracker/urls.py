from django.contrib import admin
from django.urls import path

from core_tracker.views import healthz

urlpatterns = [
    path("healthz", healthz, name="healthz"),
    path("healthz/", healthz, name="healthz-slash"),
    path("admin/", admin.site.urls),
]
