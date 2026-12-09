"""Transport-agnostic Handshake tracker & handshake-sync DataChannel protocol engine."""

from __future__ import annotations

import json
import logging
import time
from dataclasses import dataclass, field
from typing import Any

from cryptography.hazmat.primitives.asymmetric import ed25519

from strata.core.models import MAX_MESSAGE_SIZE
from strata.seeder.config import SeederConfig
from strata.seeder.store import SeederStore
from strata.seeder.verify import sign_tracker_registration

logger = logging.getLogger("strata.seeder.protocol")

# Upper bound on a single DataChannel frame (protects against memory-exhaustion frames)
MAX_DATACHANNEL_FRAME_BYTES = 2 * 1024 * 1024
# Max signatures requested or fulfilled per single control message
MAX_SIGNATURES_PER_REQUEST = 500


@dataclass(slots=True)
class SyncHandlingResult:
    """Result of handling one incoming `handshake-sync` DataChannel JSON frame."""

    outbound_frames: list[dict[str, Any]] = field(default_factory=list)
    newly_ingested: list[dict[str, Any]] = field(default_factory=list)
    rejected_count: int = 0
    duplicate_count: int = 0


class SeederProtocol:
    """
    Pure state machine implementing:
    - Ed25519 authenticated multi-cell Tracker `register` payloads.
    - Glare-free initiator decision (`self.peer_id < remote_peer_id`).
    - 3-step `handshake-sync` inventory-first negotiation (`inventory` ->
      `request_missing` -> `sync_response`) plus legacy `request_sync` compatibility.
    """

    def __init__(
        self,
        config: SeederConfig,
        store: SeederStore,
        private_key: ed25519.Ed25519PrivateKey,
        peer_id: str,
    ) -> None:
        self.config = config
        self.store = store
        self.private_key = private_key
        self.peer_id = peer_id

    def should_initiate(self, remote_peer_id: str) -> bool:
        """Deterministic glare-free initiator rule matching browser clients."""
        return bool(remote_peer_id) and self.peer_id != remote_peer_id and self.peer_id < remote_peer_id

    def build_register_payload(self, timestamp: int | None = None) -> dict[str, Any]:
        """Builds an authenticated multi-cell Tracker `register` payload."""
        ts = int(time.time()) if timestamp is None else int(timestamp)
        primary = self.config.primary_geohash
        sig = sign_tracker_registration(self.peer_id, primary, ts, self.private_key)
        payload: dict[str, Any] = {
            "type": "register",
            "peer_id": self.peer_id,
            "geohash": primary,
            "timestamp": ts,
            "signature": sig,
        }
        if len(self.config.geohashes) > 1:
            payload["geohashes"] = list(self.config.geohashes)
        return payload

    def build_initial_inventories(self) -> list[dict[str, Any]]:
        """Builds one `inventory` frame per seeded Geohash cell."""
        frames: list[dict[str, Any]] = []
        for cell in self.config.geohashes:
            sigs = self.store.list_signatures_for_cell(cell, prefix_length=min(len(cell), 5))
            frames.append(
                {
                    "type": "inventory",
                    "geohash": cell,
                    "signatures": sigs,
                }
            )
        return frames

    def chunk_sync_responses(self, messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """Chunks outbound `sync_response` messages to stay safely under WebRTC SCTP frame limits."""
        if not messages:
            return []

        max_bytes = max(1024, self.config.max_batch_bytes)
        frames: list[dict[str, Any]] = []
        current_batch: list[dict[str, Any]] = []
        current_size = 40  # JSON envelope overhead

        for msg in messages:
            encoded_len = len(
                json.dumps(msg, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode(
                    "utf-8"
                )
            )
            if current_batch and (current_size + encoded_len > max_bytes):
                frames.append({"type": "sync_response", "messages": current_batch})
                current_batch = []
                current_size = 40
            current_batch.append(msg)
            current_size += encoded_len + 1

        if current_batch:
            frames.append({"type": "sync_response", "messages": current_batch})
        return frames

    def handle_datachannel_message(
        self,
        raw_message: str | bytes,
        remote_peer_id: str = "unknown",
        *,
        now_ts: int | None = None,
    ) -> SyncHandlingResult:
        """Processes a single raw frame received over the `handshake-sync` DataChannel."""
        result = SyncHandlingResult()

        if isinstance(raw_message, bytes):
            raw_len = len(raw_message)
            if raw_len > MAX_DATACHANNEL_FRAME_BYTES:
                logger.warning("Dropping oversized DataChannel frame (%d bytes) from %s", raw_len, remote_peer_id[:8])
                result.rejected_count += 1
                return result
            try:
                text = raw_message.decode("utf-8")
            except UnicodeDecodeError:
                result.rejected_count += 1
                return result
        elif isinstance(raw_message, str):
            raw_len = len(raw_message.encode("utf-8"))
            if raw_len > MAX_DATACHANNEL_FRAME_BYTES:
                logger.warning("Dropping oversized DataChannel frame (%d bytes) from %s", raw_len, remote_peer_id[:8])
                result.rejected_count += 1
                return result
            text = raw_message
        else:
            result.rejected_count += 1
            return result

        try:
            data = json.loads(text)
        except json.JSONDecodeError:
            result.rejected_count += 1
            return result

        if not isinstance(data, dict):
            result.rejected_count += 1
            return result

        msg_type = data.get("type")

        # Step 1 -> Step 2: Receive inventory, request only missing signatures
        if msg_type == "inventory":
            geohash = data.get("geohash")
            signatures = data.get("signatures")
            if (
                not isinstance(geohash, str)
                or not geohash
                or not isinstance(signatures, list)
                or not all(isinstance(s, str) for s in signatures)
            ):
                result.rejected_count += 1
                return result

            if not self.store.matches_seeded_cells(geohash):
                return result

            local_sigs = self.store.list_all_signatures()
            missing = [
                sig
                for sig in dict.fromkeys(signatures)
                if sig and sig not in local_sigs
            ][:MAX_SIGNATURES_PER_REQUEST]

            if missing:
                result.outbound_frames.append(
                    {
                        "type": "request_missing",
                        "signatures": missing,
                    }
                )
            return result

        # Step 2 -> Step 3: Deliver only requested signatures from sovereign DuckDB store
        if msg_type == "request_missing":
            signatures = data.get("signatures")
            if not isinstance(signatures, list) or not all(isinstance(s, str) for s in signatures):
                result.rejected_count += 1
                return result

            capped = signatures[:MAX_SIGNATURES_PER_REQUEST]
            messages = self.store.get_wire_messages_by_signatures(capped)
            result.outbound_frames.extend(self.chunk_sync_responses(messages))
            return result

        # Legacy compatibility: direct request_sync by geohash prefix
        if msg_type == "request_sync":
            geohash = data.get("geohash")
            if not isinstance(geohash, str) or not geohash:
                result.rejected_count += 1
                return result
            if not self.store.matches_seeded_cells(geohash):
                return result

            sigs = self.store.list_signatures_for_cell(geohash, prefix_length=min(len(geohash), 5))
            messages = self.store.get_wire_messages_by_signatures(sigs[:MAX_SIGNATURES_PER_REQUEST])
            result.outbound_frames.extend(self.chunk_sync_responses(messages))
            return result

        # Step 3: Receive wire messages, enforce zero-trust verification + spam cap + ingest
        if msg_type == "sync_response":
            incoming = data.get("messages")
            if incoming is None:
                incoming = data.get("graffitis")
            if not isinstance(incoming, list):
                result.rejected_count += 1
                return result

            for item in incoming:
                if not isinstance(item, dict):
                    result.rejected_count += 1
                    continue
                item_size = len(
                    json.dumps(item, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
                )
                if item_size > MAX_MESSAGE_SIZE:
                    result.rejected_count += 1
                    continue

                ingest = self.store.ingest_wire_message(
                    item, raw_size_bytes=item_size, now_ts=now_ts
                )
                if ingest.accepted:
                    result.newly_ingested.append(item)
                elif ingest.duplicate:
                    result.duplicate_count += 1
                else:
                    result.rejected_count += 1
                    logger.debug(
                        "Rejected message from %s: %s",
                        remote_peer_id[:8],
                        ingest.reason,
                    )
            return result

        result.rejected_count += 1
        return result
