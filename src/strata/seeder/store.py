"""Sovereign DuckDB-backed storage, spam cap, and metabolism engine for the community seeder."""

from __future__ import annotations

import calendar
import datetime
import json
import logging
import time
from dataclasses import dataclass
from typing import Any

import pygeohash as pgh

from strata.core.storage import StrataStorage
from strata.seeder.verify import verify_wire_message

logger = logging.getLogger("strata.seeder.store")


@dataclass(frozen=True, slots=True)
class IngestResult:
    accepted: bool
    duplicate: bool = False
    reason: str = ""
    signature: str = ""


def epoch_bounds_utc(timestamp: int | float) -> tuple[int, int]:
    """Returns inclusive (start_ts, end_ts) UNIX timestamps for the YYYY-MM UTC epoch of timestamp."""
    dt = datetime.datetime.fromtimestamp(int(timestamp), tz=datetime.timezone.utc)
    start = datetime.datetime(dt.year, dt.month, 1, 0, 0, 0, tzinfo=datetime.timezone.utc)
    last_day = calendar.monthrange(dt.year, dt.month)[1]
    end = datetime.datetime(dt.year, dt.month, last_day, 23, 59, 59, tzinfo=datetime.timezone.utc)
    return int(start.timestamp()), int(end.timestamp())


class SeederStore:
    """
    Sovereign local-first custody store for a community seeder peer.

    Reuses StrataStorage (DuckDB `graffitis` & `trusted_handshakes` tables) while preserving:
    - Verbatim canonical `raw_json` storage for zero-drift P2P re-seeding.
    - Configurable Geohash cell filter.
    - Local per-author-per-epoch spam quota protection.
    - Local TTL (`retention_days`) + FIFO (`max_messages`) metabolism with immunity for
      pinned messages and trusted contacts (Invariant 4).
    """

    def __init__(
        self,
        db_path: str = ":memory:",
        geohashes: list[str] | None = None,
        max_messages: int = 5000,
        retention_days: int = 30,
        max_per_author_per_epoch: int = 100,
    ) -> None:
        self.storage = StrataStorage(db_path=db_path)
        self.geohashes = [g.strip().lower() for g in (geohashes or []) if g.strip()]
        self.max_messages = max_messages
        self.retention_days = retention_days
        self.max_per_author_per_epoch = max_per_author_per_epoch

    def matches_seeded_cells(self, geohash: str) -> bool:
        """Returns True if geohash belongs to any configured seeded spatial cell."""
        if not self.geohashes:
            return True
        norm = geohash.strip().lower()
        return any(norm.startswith(cell) or cell.startswith(norm) for cell in self.geohashes)

    def has_signature(self, signature: str) -> bool:
        row = self.storage.con.execute(
            "SELECT 1 FROM graffitis WHERE signature = ?", [signature]
        ).fetchone()
        return row is not None

    def count_author_messages_in_epoch(self, author_pk: str, timestamp: int | float) -> int:
        start_ts, end_ts = epoch_bounds_utc(timestamp)
        row = self.storage.con.execute(
            """
            SELECT COUNT(*) FROM graffitis
            WHERE author_pk = ? AND timestamp BETWEEN ? AND ?
            """,
            [author_pk, start_ts, end_ts],
        ).fetchone()
        return int(row[0]) if row else 0

    def ingest_wire_message(
        self,
        wire_msg: Any,
        *,
        raw_size_bytes: int | None = None,
        is_pinned: bool = False,
        now_ts: int | None = None,
    ) -> IngestResult:
        """
        Verifies and ingests a single wire message dict if it passes:
        1. Zero-trust closed-schema + 64 KB + Ed25519 signature verification.
        2. Seeded Geohash cell match.
        3. Deduplication by signature.
        4. Retention window check (optional, if retention_days > 0 and unpinned/untrusted).
        5. Local per-author-per-epoch spam quota (bypassed for trusted contacts).
        """
        valid, reason = verify_wire_message(wire_msg, raw_size_bytes=raw_size_bytes)
        if not valid:
            return IngestResult(accepted=False, reason=reason)

        header = wire_msg["header"]
        anchor = wire_msg["anchor"]
        content = wire_msg["content"]

        sig_hex: str = header["signature"]
        author_pk: str = header["author_pk"]
        parent_sig: str | None = header.get("parent_signature")
        geohash: str = anchor["geohash"].lower()
        ts = int(anchor["timestamp"])

        if not self.matches_seeded_cells(geohash):
            return IngestResult(accepted=False, reason="OUT_OF_SEEDED_CELLS", signature=sig_hex)

        if self.has_signature(sig_hex):
            return IngestResult(accepted=False, duplicate=True, reason="DUPLICATE", signature=sig_hex)

        trusted = self.storage.is_trusted(author_pk)

        # Reject already-expired messages on ingest unless pinned or trusted
        if self.retention_days > 0 and not is_pinned and not trusted:
            ref_now = int(time.time()) if now_ts is None else int(now_ts)
            cutoff = ref_now - (self.retention_days * 86400)
            if ts < cutoff:
                return IngestResult(accepted=False, reason="EXPIRED_BY_RETENTION", signature=sig_hex)

        # Local per-author-per-epoch spam cap (trusted contacts are exempt)
        if self.max_per_author_per_epoch > 0 and not trusted:
            existing_in_epoch = self.count_author_messages_in_epoch(author_pk, ts)
            if existing_in_epoch >= self.max_per_author_per_epoch:
                return IngestResult(
                    accepted=False,
                    reason="AUTHOR_EPOCH_QUOTA_EXCEEDED",
                    signature=sig_hex,
                )

        coords = anchor.get("coordinates")
        if isinstance(coords, dict) and "lat" in coords and "lon" in coords:
            lat = float(coords["lat"])
            lon = float(coords["lon"])
        else:
            try:
                decoded = pgh.decode(geohash)
                lat = float(decoded[0])
                lon = float(decoded[1])
            except Exception:
                lat, lon = 0.0, 0.0

        attachments_json = json.dumps(content.get("attachments") or [], ensure_ascii=False)
        raw_json = json.dumps(wire_msg, sort_keys=True, separators=(",", ":"), ensure_ascii=False)

        self.storage.con.execute(
            """
            INSERT OR REPLACE INTO graffitis (
                signature, author_pk, parent_signature, timestamp,
                geohash, lat, lon, content_text, attachments_json,
                is_pinned, raw_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            [
                sig_hex,
                author_pk,
                parent_sig,
                ts,
                geohash,
                lat,
                lon,
                content["text"],
                attachments_json,
                is_pinned,
                raw_json,
            ],
        )

        # Keep local storage budget bounded on ingest
        if self.max_messages > 0 and self.count_messages() > self.max_messages:
            self.run_metabolism(now_ts=now_ts)

        return IngestResult(accepted=True, signature=sig_hex)

    def run_metabolism(self, now_ts: int | None = None) -> dict[str, int]:
        """
        Executes local storage metabolism respecting Invariant 4 immunity:
        - Pinned messages (`is_pinned = TRUE`) and trusted authors (`trusted_handshakes`)
          are NEVER evicted automatically.
        1. TTL eviction: removes non-immune messages older than `retention_days`.
        2. FIFO budget eviction: removes oldest non-immune messages above `max_messages`.
        """
        ref_now = int(time.time()) if now_ts is None else int(now_ts)
        ttl_deleted = 0
        fifo_deleted = 0

        if self.retention_days > 0:
            cutoff = ref_now - (self.retention_days * 86400)
            before = self.count_messages()
            self.storage.con.execute(
                """
                DELETE FROM graffitis
                WHERE timestamp < ?
                  AND is_pinned = FALSE
                  AND author_pk NOT IN (SELECT public_key FROM trusted_handshakes)
                """,
                [cutoff],
            )
            ttl_deleted = max(0, before - self.count_messages())

        if self.max_messages > 0:
            current = self.count_messages()
            if current > self.max_messages:
                excess = current - self.max_messages
                self.storage.metabolism_cleanup(limit=excess)
                fifo_deleted = max(0, current - self.count_messages())

        remaining = self.count_messages()
        if ttl_deleted or fifo_deleted:
            logger.info(
                "Metabolism cleanup complete: ttl_deleted=%d fifo_deleted=%d remaining=%d",
                ttl_deleted,
                fifo_deleted,
                remaining,
            )
        return {
            "ttl_deleted": ttl_deleted,
            "fifo_deleted": fifo_deleted,
            "remaining": remaining,
        }

    def list_signatures_for_cell(self, geohash: str, prefix_length: int = 5) -> list[str]:
        """Returns stored message signatures matching the spatial cell prefix."""
        prefix = geohash.strip().lower()[:prefix_length]
        if not prefix:
            return []
        rows = self.storage.con.execute(
            "SELECT signature FROM graffitis WHERE geohash LIKE ? ORDER BY timestamp DESC",
            [f"{prefix}%"],
        ).fetchall()
        return [row[0] for row in rows]

    def list_all_signatures(self) -> set[str]:
        rows = self.storage.con.execute("SELECT signature FROM graffitis").fetchall()
        return {row[0] for row in rows}

    def get_wire_messages_by_signatures(self, signatures: list[str]) -> list[dict[str, Any]]:
        """Returns verbatim stored wire message dicts for the requested signatures."""
        if not signatures:
            return []
        unique_sigs = list(dict.fromkeys(s for s in signatures if isinstance(s, str) and s))
        if not unique_sigs:
            return []

        placeholders = ",".join("?" for _ in unique_sigs)
        rows = self.storage.con.execute(
            f"SELECT raw_json FROM graffitis WHERE signature IN ({placeholders}) ORDER BY timestamp ASC",
            unique_sigs,
        ).fetchall()

        messages: list[dict[str, Any]] = []
        for (raw_json,) in rows:
            try:
                parsed = json.loads(raw_json) if isinstance(raw_json, str) else raw_json
                if isinstance(parsed, dict):
                    messages.append(parsed)
            except (TypeError, json.JSONDecodeError):
                continue
        return messages

    def pin_message(self, signature: str, pinned: bool = True) -> None:
        self.storage.con.execute(
            "UPDATE graffitis SET is_pinned = ? WHERE signature = ?",
            [bool(pinned), signature],
        )

    def add_trusted_author(self, public_key: str, alias: str | None = None) -> None:
        self.storage.add_trusted_handshake(public_key=public_key, alias=alias)

    def count_messages(self) -> int:
        return self.storage.count_graffitis()

    def close(self) -> None:
        self.storage.close()
