from collections import defaultdict, deque
import json
import re
import time

from channels.db import database_sync_to_async
from channels.generic.websocket import AsyncWebsocketConsumer
from cryptography.hazmat.primitives.asymmetric import ed25519
from django.conf import settings

from core_tracker.models import ActivePeer

MAX_TIMESTAMP_SKEW_SECONDS = 120
GEOHASH_RE = re.compile(r"^[a-z0-9]{1,12}$")

# Strictly ephemeral in-memory matchmaking state (Invariant 3: zero message/account persistence)
# room_prefix -> { peer_id: {"peer_id": ..., "geohash": ..., "geohashes": [...], "channel_name": ...} }
EPHEMERAL_ROOMS: dict[str, dict[str, dict]] = defaultdict(dict)
# peer_id -> set of room_prefixes currently joined
EPHEMERAL_PEER_ROOMS: dict[str, set[str]] = defaultdict(set)
# Server boot timestamp for /healthz uptime reporting
TRACKER_STARTED_AT: float = time.monotonic()


class SlidingWindowRateLimiter:
    """Lightweight in-memory sliding-window rate limiter keyed by client/peer."""

    def __init__(self) -> None:
        self._buckets: dict[str, deque[float]] = defaultdict(deque)

    def allow(self, key: str, limit: int, window_seconds: int) -> bool:
        if limit <= 0:
            return True
        now = time.monotonic()
        cutoff = now - window_seconds
        bucket = self._buckets[key]
        while bucket and bucket[0] <= cutoff:
            bucket.popleft()
        if len(bucket) >= limit:
            return False
        bucket.append(now)
        return True

    def clear(self) -> None:
        self._buckets.clear()


RATE_LIMITER = SlidingWindowRateLimiter()


def get_tracker_metrics() -> dict[str, int]:
    """Returns anonymous operational counters (no PII) for /healthz."""
    active_rooms = sum(1 for peers in EPHEMERAL_ROOMS.values() if peers)
    active_peers = len(EPHEMERAL_PEER_ROOMS)
    uptime_seconds = max(0, int(time.monotonic() - TRACKER_STARTED_AT))
    return {
        "active_peers": active_peers,
        "active_rooms": active_rooms,
        "uptime_seconds": uptime_seconds,
    }


def reset_ephemeral_state() -> None:
    """Clears in-memory rooms and rate-limiter buckets (used in tests)."""
    EPHEMERAL_ROOMS.clear()
    EPHEMERAL_PEER_ROOMS.clear()
    RATE_LIMITER.clear()


def is_valid_geohash(value: object) -> bool:
    return isinstance(value, str) and bool(GEOHASH_RE.match(value.strip().lower()))


def normalize_geohash_list(primary: str, extra: object, max_cells: int) -> list[str] | None:
    """Normalizes single or multi-cell geohash subscriptions with strict validation and upper bound.
    Returns None if any entry is invalid or if the count exceeds `max_cells`.
    """
    if not is_valid_geohash(primary):
        return None

    primary_norm = primary.strip().lower()
    raw_items: list[object] = [primary_norm]

    if extra is not None:
        if not isinstance(extra, list):
            return None
        raw_items.extend(extra)

    seen: set[str] = set()
    normalized: list[str] = []
    for item in raw_items:
        if not is_valid_geohash(item):
            return None
        clean = item.strip().lower()
        if clean not in seen:
            seen.add(clean)
            normalized.append(clean)

    # Deduplicate by room prefix (5 chars) when checking the upper bound
    room_prefixes = {gh[:5] for gh in normalized}
    if len(room_prefixes) > max_cells or len(normalized) > max_cells:
        return None

    return normalized


def is_origin_allowed(origin: str | None) -> bool:
    """Checks an incoming WebSocket Origin header against TRACKER_ALLOWED_ORIGINS."""
    allowed = getattr(settings, "TRACKER_ALLOWED_ORIGINS", [])
    if not allowed:
        return True
    if not origin:
        return False
    clean_origin = origin.strip().rstrip("/")
    allowed_norm = {item.strip().rstrip("/") for item in allowed}
    return clean_origin in allowed_norm


def verify_registration_signature(
    peer_id: str,
    geohash: str,
    timestamp: int | float | str,
    signature: str,
    max_skew_seconds: int = MAX_TIMESTAMP_SKEW_SECONDS,
) -> bool:
    """Verifies that the registration message was signed by the private key
    corresponding to peer_id (Ed25519 public key in 64-hex format).

    The signed challenge is: 'REGISTER:<peer_id>:<geohash>:<int(timestamp)>'
    """
    try:
        now = time.time()
        ts = int(float(timestamp))
        if abs(now - ts) > max_skew_seconds:
            return False

        if not isinstance(peer_id, str) or len(peer_id) != 64:
            return False

        if not isinstance(signature, str) or len(signature) != 128:
            return False

        pub_bytes = bytes.fromhex(peer_id)
        sig_bytes = bytes.fromhex(signature)

        challenge = f"REGISTER:{peer_id}:{geohash}:{ts}".encode("utf-8")
        pub_key = ed25519.Ed25519PublicKey.from_public_bytes(pub_bytes)
        pub_key.verify(sig_bytes, challenge)
        return True
    except Exception:
        return False


class TrackerConsumer(AsyncWebsocketConsumer):
    def _extract_header(self, name: bytes) -> str | None:
        headers = self.scope.get("headers") or []
        target = name.lower()
        for k, v in headers:
            if k.lower() == target:
                return v.decode("utf-8", errors="ignore")
        return None

    def _client_rate_key(self, action: str) -> str:
        client = self.scope.get("client")
        if client and len(client) > 0 and client[0]:
            ident = client[0]
        elif action == "signal" and self.peer_id:
            ident = self.peer_id
        else:
            ident = self.channel_name or "unknown"
        return f"{action}:{ident}"

    async def connect(self):
        origin = self._extract_header(b"origin")
        if not is_origin_allowed(origin):
            await self.close(code=4403)
            return

        await self.accept()
        self.peer_id: str | None = None
        self.geohash: str | None = None
        self.subscribed_rooms: set[str] = set()

    async def disconnect(self, close_code):
        if getattr(self, "peer_id", None):
            peer_id = self.peer_id
            rooms_to_leave = set(self.subscribed_rooms) | set(EPHEMERAL_PEER_ROOMS.pop(peer_id, set()))
            await self.unregister_peer(peer_id)

            for room_prefix in rooms_to_leave:
                EPHEMERAL_ROOMS[room_prefix].pop(peer_id, None)
                if not EPHEMERAL_ROOMS[room_prefix]:
                    EPHEMERAL_ROOMS.pop(room_prefix, None)
                group_name = f"geo_{room_prefix}"
                await self.channel_layer.group_discard(group_name, self.channel_name)
                await self.channel_layer.group_send(
                    group_name,
                    {
                        "type": "peer_left_message",
                        "sender_channel_name": self.channel_name,
                        "message": {"type": "peer_left", "peer_id": peer_id},
                    },
                )
            self.subscribed_rooms.clear()

    async def receive(self, text_data):
        max_bytes = getattr(settings, "TRACKER_MAX_PAYLOAD_BYTES", 64 * 1024)
        if not isinstance(text_data, str) or len(text_data.encode("utf-8")) > max_bytes:
            await self.send(
                text_data=json.dumps({
                    "type": "error",
                    "code": "PAYLOAD_TOO_LARGE",
                    "message": f"Payload exceeds maximum allowed size of {max_bytes} bytes",
                })
            )
            return

        try:
            data = json.loads(text_data)
        except json.JSONDecodeError:
            return

        if not isinstance(data, dict):
            return

        msg_type = data.get("type")
        rate_window = getattr(settings, "TRACKER_RATE_WINDOW_SECONDS", 60)

        if msg_type == "register":
            reg_limit = getattr(settings, "TRACKER_REGISTER_RATE_LIMIT", 15)
            if not RATE_LIMITER.allow(self._client_rate_key("register"), reg_limit, rate_window):
                await self.send(
                    text_data=json.dumps({
                        "type": "error",
                        "code": "RATE_LIMITED",
                        "message": "Too many registration requests; please slow down",
                    })
                )
                return

            peer_id = data.get("peer_id")
            geohash = data.get("geohash")
            extra_geohashes = data.get("geohashes")
            timestamp = data.get("timestamp")
            signature = data.get("signature")

            if not peer_id or not geohash or timestamp is None or not signature:
                await self.send(
                    text_data=json.dumps({
                        "type": "error",
                        "code": "AUTH_FAILED",
                        "message": "Missing required registration fields (peer_id, geohash, timestamp, signature)",
                    })
                )
                return

            if not verify_registration_signature(peer_id, geohash, timestamp, signature):
                await self.send(
                    text_data=json.dumps({
                        "type": "error",
                        "code": "AUTH_FAILED",
                        "message": "Invalid registration signature or expired timestamp",
                    })
                )
                return

            if self.peer_id and self.peer_id != peer_id:
                await self.send(
                    text_data=json.dumps({
                        "type": "error",
                        "code": "AUTH_FAILED",
                        "message": "Cannot re-register with different peer_id on same connection",
                    })
                )
                return

            max_cells = getattr(settings, "TRACKER_MAX_CELLS", 9)
            normalized_geohashes = normalize_geohash_list(geohash, extra_geohashes, max_cells)
            if normalized_geohashes is None:
                await self.send(
                    text_data=json.dumps({
                        "type": "error",
                        "code": "INVALID_GEOHASH",
                        "message": f"Invalid geohash or exceeds max {max_cells} subscribed cells",
                    })
                )
                return

            primary_geohash = normalized_geohashes[0]
            new_rooms = {gh[:5] for gh in normalized_geohashes}
            removed_rooms = self.subscribed_rooms - new_rooms
            added_rooms = new_rooms - self.subscribed_rooms

            # Leave removed rooms cleanly
            for old_prefix in removed_rooms:
                EPHEMERAL_ROOMS[old_prefix].pop(peer_id, None)
                if not EPHEMERAL_ROOMS[old_prefix]:
                    EPHEMERAL_ROOMS.pop(old_prefix, None)
                old_group = f"geo_{old_prefix}"
                await self.channel_layer.group_discard(old_group, self.channel_name)
                await self.channel_layer.group_send(
                    old_group,
                    {
                        "type": "peer_left_message",
                        "sender_channel_name": self.channel_name,
                        "message": {"type": "peer_left", "peer_id": peer_id},
                    },
                )

            self.peer_id = peer_id
            self.geohash = primary_geohash
            self.subscribed_rooms = new_rooms
            EPHEMERAL_PEER_ROOMS[peer_id] = set(new_rooms)

            # Register primary presence in ephemeral ActivePeer table (backwards-compatible)
            await self.register_peer(peer_id, primary_geohash, self.channel_name)

            # Join all target rooms and update ephemeral presence records
            peer_record = {
                "peer_id": peer_id,
                "geohash": primary_geohash,
                "geohashes": normalized_geohashes,
                "channel_name": self.channel_name,
            }
            for room_prefix in new_rooms:
                EPHEMERAL_ROOMS[room_prefix][peer_id] = peer_record
                await self.channel_layer.group_add(f"geo_{room_prefix}", self.channel_name)

            # Aggregate deduplicated neighbors across all subscribed cells
            peers = await self.get_nearby_peers_multi(peer_id, new_rooms)

            await self.send(
                text_data=json.dumps({
                    "type": "peer_list",
                    "peers": peers,
                })
            )

            # Broadcast peer_joined to newly entered rooms (or all rooms on initial registration)
            notify_rooms = added_rooms if added_rooms else new_rooms
            for room_prefix in notify_rooms:
                await self.channel_layer.group_send(
                    f"geo_{room_prefix}",
                    {
                        "type": "peer_joined_message",
                        "sender_channel_name": self.channel_name,
                        "peer_id": peer_id,
                        "geohash": primary_geohash,
                    },
                )

        elif msg_type == "signal":
            if not self.peer_id:
                await self.send(
                    text_data=json.dumps({
                        "type": "error",
                        "code": "UNAUTHENTICATED",
                        "message": "Must register and authenticate before sending signaling messages",
                    })
                )
                return

            sig_limit = getattr(settings, "TRACKER_SIGNAL_RATE_LIMIT", 120)
            if not RATE_LIMITER.allow(self._client_rate_key("signal"), sig_limit, rate_window):
                await self.send(
                    text_data=json.dumps({
                        "type": "error",
                        "code": "RATE_LIMITED",
                        "message": "Too many signaling messages; please slow down",
                    })
                )
                return

            target_peer_id = data.get("target")
            signal_data = data.get("signal")

            if not target_peer_id or not signal_data:
                return

            target_channel = await self.get_peer_channel(target_peer_id)
            if target_channel:
                await self.channel_layer.send(
                    target_channel,
                    {
                        "type": "signal_message",
                        "sender": self.peer_id,
                        "signal": signal_data,
                    },
                )

    # Handlers for group messages

    async def peer_joined_message(self, event):
        if event["sender_channel_name"] != self.channel_name:
            await self.send(
                text_data=json.dumps({
                    "type": "peer_joined",
                    "peer_id": event["peer_id"],
                    "geohash": event["geohash"],
                })
            )

    async def signal_message(self, event):
        await self.send(
            text_data=json.dumps({
                "type": "signal",
                "sender": event["sender"],
                "signal": event["signal"],
            })
        )

    async def peer_left_message(self, event):
        if event["sender_channel_name"] != self.channel_name:
            await self.send(text_data=json.dumps(event["message"]))

    # Database & Ephemeral Helpers

    @database_sync_to_async
    def register_peer(self, peer_id: str, geohash: str, channel_name: str):
        ActivePeer.objects.update_or_create(
            peer_id=peer_id,
            defaults={"geohash": geohash, "channel_name": channel_name},
        )

    @database_sync_to_async
    def unregister_peer(self, peer_id: str):
        try:
            peer = ActivePeer.objects.get(peer_id=peer_id)
            geohash = peer.geohash
            peer.delete()
            return geohash
        except ActivePeer.DoesNotExist:
            return None

    async def get_nearby_peers_multi(self, peer_id: str, room_prefixes: set[str]) -> list[dict]:
        """Returns deduplicated neighbors across all subscribed geohash rooms."""
        discovered: dict[str, dict] = {}
        for prefix in room_prefixes:
            for other_id, rec in EPHEMERAL_ROOMS.get(prefix, {}).items():
                if other_id != peer_id and other_id not in discovered:
                    discovered[other_id] = {
                        "peer_id": rec["peer_id"],
                        "geohash": rec["geohash"],
                    }

        # Merge any ActivePeer records from DB that match any prefix (supports tests inserting ActivePeer directly)
        db_peers = await self._get_db_peers_by_prefixes(peer_id, room_prefixes)
        for p in db_peers:
            if p["peer_id"] not in discovered:
                discovered[p["peer_id"]] = p

        return list(discovered.values())

    @database_sync_to_async
    def _get_db_peers_by_prefixes(self, peer_id: str, room_prefixes: set[str]) -> list[dict]:
        from django.db.models import Q

        if not room_prefixes:
            return []
        q = Q()
        for prefix in room_prefixes:
            q |= Q(geohash__startswith=prefix)
        peers = ActivePeer.objects.filter(q).exclude(peer_id=peer_id)
        return [{"peer_id": p.peer_id, "geohash": p.geohash} for p in peers]

    @database_sync_to_async
    def get_peer_channel(self, peer_id: str):
        # Fast-path ephemeral lookup first
        for prefix in EPHEMERAL_PEER_ROOMS.get(peer_id, ()):
            rec = EPHEMERAL_ROOMS.get(prefix, {}).get(peer_id)
            if rec:
                return rec["channel_name"]
        try:
            return ActivePeer.objects.get(peer_id=peer_id).channel_name
        except ActivePeer.DoesNotExist:
            return None
