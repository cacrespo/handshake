"""Configuration and environment parsing for the optional headless community seeder peer."""

from __future__ import annotations

import os
import re
from dataclasses import dataclass, field

GEOHASH_CELL_RE = re.compile(r"^[a-z0-9]{1,12}$")
MAX_SEEDED_CELLS = 9
DEFAULT_TRACKER_URL = "ws://localhost:8000/ws/tracker/"
DEFAULT_STUN_SERVERS = ("stun:stun.l.google.com:19302",)


def parse_geohashes(raw: str | list[str]) -> list[str]:
    """Parses, normalizes, deduplicates, and validates up to MAX_SEEDED_CELLS geohash prefixes."""
    if isinstance(raw, str):
        items = [part.strip().lower() for part in raw.split(",") if part.strip()]
    else:
        items = [str(part).strip().lower() for part in raw if str(part).strip()]

    cells: list[str] = []
    seen: set[str] = set()
    for cell in items:
        if not GEOHASH_CELL_RE.match(cell):
            raise ValueError(f"Invalid geohash cell '{cell}': must match ^[a-z0-9]{{1,12}}$")
        if cell not in seen:
            seen.add(cell)
            cells.append(cell)

    if not cells:
        raise ValueError("At least one geohash cell must be configured via --geohashes")
    if len(cells) > MAX_SEEDED_CELLS:
        raise ValueError(
            f"Too many geohash cells ({len(cells)}): maximum allowed per peer is {MAX_SEEDED_CELLS}"
        )
    return cells


def parse_stun_servers(raw: str | list[str] | None) -> list[str]:
    if raw is None:
        return list(DEFAULT_STUN_SERVERS)
    if isinstance(raw, str):
        items = [part.strip() for part in raw.split(",") if part.strip()]
    else:
        items = [str(part).strip() for part in raw if str(part).strip()]
    return items or list(DEFAULT_STUN_SERVERS)


@dataclass(slots=True)
class SeederConfig:
    """Sovereign local configuration for a 24/7 headless Handshake community seeder."""

    tracker_url: str = DEFAULT_TRACKER_URL
    geohashes: list[str] = field(default_factory=lambda: ["69y6z"])
    max_messages: int = 5000
    retention_days: int = 30
    max_per_author_per_epoch: int = 100
    key_file: str = "./seeder-data/seeder.key"
    db_path: str = "./seeder-data/seeder.duckdb"
    stun_servers: list[str] = field(default_factory=lambda: list(DEFAULT_STUN_SERVERS))
    origin: str | None = None
    reconnect_delay: float = 5.0
    metabolism_interval: float = 300.0
    max_batch_bytes: int = 48 * 1024

    def __post_init__(self) -> None:
        self.tracker_url = self.tracker_url.strip()
        if not (
            self.tracker_url.startswith("ws://") or self.tracker_url.startswith("wss://")
        ):
            raise ValueError(
                f"Invalid tracker_url '{self.tracker_url}': must start with ws:// or wss://"
            )
        self.geohashes = parse_geohashes(self.geohashes)
        self.stun_servers = parse_stun_servers(self.stun_servers)
        if self.max_messages < 0:
            raise ValueError("max_messages must be >= 0")
        if self.retention_days < 0:
            raise ValueError("retention_days must be >= 0")
        if self.max_per_author_per_epoch < 0:
            raise ValueError("max_per_author_per_epoch must be >= 0")
        if self.reconnect_delay <= 0:
            raise ValueError("reconnect_delay must be > 0")
        if self.metabolism_interval <= 0:
            raise ValueError("metabolism_interval must be > 0")

    @property
    def primary_geohash(self) -> str:
        return self.geohashes[0]

    @classmethod
    def from_env(cls) -> SeederConfig:
        """Builds a SeederConfig from HANDSHAKE_* environment variables."""
        tracker_url = os.environ.get("HANDSHAKE_TRACKER_URL", DEFAULT_TRACKER_URL)
        geohashes_raw = os.environ.get("HANDSHAKE_SEEDER_GEOHASHES", "69y6z")
        max_messages = int(os.environ.get("HANDSHAKE_SEEDER_MAX_MESSAGES", "5000"))
        retention_days = int(os.environ.get("HANDSHAKE_SEEDER_RETENTION_DAYS", "30"))
        max_per_author = int(
            os.environ.get("HANDSHAKE_SEEDER_MAX_PER_AUTHOR_PER_EPOCH", "100")
        )
        key_file = os.environ.get("HANDSHAKE_SEEDER_KEY_FILE", "./seeder-data/seeder.key")
        db_path = os.environ.get("HANDSHAKE_SEEDER_DB_PATH", "./seeder-data/seeder.duckdb")
        stun_raw = os.environ.get("HANDSHAKE_SEEDER_STUN_SERVERS")
        origin = os.environ.get("HANDSHAKE_SEEDER_ORIGIN") or None
        reconnect_delay = float(os.environ.get("HANDSHAKE_SEEDER_RECONNECT_DELAY", "5.0"))
        metabolism_interval = float(
            os.environ.get("HANDSHAKE_SEEDER_METABOLISM_INTERVAL", "300.0")
        )

        return cls(
            tracker_url=tracker_url,
            geohashes=parse_geohashes(geohashes_raw),
            max_messages=max_messages,
            retention_days=retention_days,
            max_per_author_per_epoch=max_per_author,
            key_file=key_file,
            db_path=db_path,
            stun_servers=parse_stun_servers(stun_raw),
            origin=origin,
            reconnect_delay=reconnect_delay,
            metabolism_interval=metabolism_interval,
        )
