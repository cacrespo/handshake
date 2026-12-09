# ruff: noqa: E402
import asyncio
import os
import sys
import time
from pathlib import Path

# Ensure tracker is in Python path and Django is configured
TRACKER_DIR = Path(__file__).resolve().parent.parent / "tracker"
if str(TRACKER_DIR) not in sys.path:
    sys.path.insert(0, str(TRACKER_DIR))

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "tracker.settings")
import django

django.setup()

from django.core.management import call_command
call_command("migrate", verbosity=0)

from channels.testing import WebsocketCommunicator
from cryptography.hazmat.primitives.asymmetric import ed25519
from django.test import Client, override_settings
import pytest
from core_tracker.consumers import TrackerConsumer, reset_ephemeral_state
from core_tracker.models import ActivePeer


@pytest.fixture(autouse=True)
def _clean_tracker_state():
    reset_ephemeral_state()
    ActivePeer.objects.all().delete()
    yield
    reset_ephemeral_state()
    ActivePeer.objects.all().delete()


def _sign(peer_id: str, geohash: str, timestamp: int, priv_key) -> str:
    challenge = f"REGISTER:{peer_id}:{geohash}:{timestamp}".encode("utf-8")
    return priv_key.sign(challenge).hex()


def test_tracker_valid_registration_and_teardown():
    async def _run():
        priv_key = ed25519.Ed25519PrivateKey.generate()
        pub_hex = priv_key.public_key().public_bytes_raw().hex()
        geohash = "69y7pg3"
        ts = int(time.time())
        sig = _sign(pub_hex, geohash, ts, priv_key)

        comm = WebsocketCommunicator(TrackerConsumer.as_asgi(), "/ws/tracker/")
        connected, _ = await comm.connect()
        assert connected

        await comm.send_json_to({
            "type": "register",
            "peer_id": pub_hex,
            "geohash": geohash,
            "timestamp": ts,
            "signature": sig,
        })

        resp = await comm.receive_json_from()
        assert resp["type"] == "peer_list"

        exists = await ActivePeer.objects.filter(peer_id=pub_hex).aexists()
        assert exists is True

        await comm.disconnect()
        exists_after = await ActivePeer.objects.filter(peer_id=pub_hex).aexists()
        assert exists_after is False

    asyncio.run(_run())


def test_tracker_unauthenticated_registration_rejected():
    async def _run():
        comm = WebsocketCommunicator(TrackerConsumer.as_asgi(), "/ws/tracker/")
        connected, _ = await comm.connect()
        assert connected

        # Registration without signature
        await comm.send_json_to({
            "type": "register",
            "peer_id": "aa" * 32,
            "geohash": "69y7pg3",
        })
        resp = await comm.receive_json_from()
        assert resp["type"] == "error"
        assert resp["code"] == "AUTH_FAILED"

        # Signal without authenticating
        await comm.send_json_to({
            "type": "signal",
            "target": "bb" * 32,
            "signal": {"candidate": "dummy"},
        })
        resp_sig = await comm.receive_json_from()
        assert resp_sig["type"] == "error"
        assert resp_sig["code"] == "UNAUTHENTICATED"

        await comm.disconnect()

    asyncio.run(_run())


def test_tracker_expired_timestamp_rejected():
    async def _run():
        priv_key = ed25519.Ed25519PrivateKey.generate()
        pub_hex = priv_key.public_key().public_bytes_raw().hex()
        geohash = "69y7pg3"
        expired_ts = int(time.time()) - 300
        sig = _sign(pub_hex, geohash, expired_ts, priv_key)

        comm = WebsocketCommunicator(TrackerConsumer.as_asgi(), "/ws/tracker/")
        connected, _ = await comm.connect()
        assert connected

        await comm.send_json_to({
            "type": "register",
            "peer_id": pub_hex,
            "geohash": geohash,
            "timestamp": expired_ts,
            "signature": sig,
        })

        resp = await comm.receive_json_from()
        assert resp["type"] == "error"
        assert resp["code"] == "AUTH_FAILED"

        exists = await ActivePeer.objects.filter(peer_id=pub_hex).aexists()
        assert exists is False

        await comm.disconnect()

    asyncio.run(_run())


def test_tracker_multicell_discovery_and_cell_limit():
    async def _run():
        reset_ephemeral_state()
        priv_a = ed25519.Ed25519PrivateKey.generate()
        pub_a = priv_a.public_key().public_bytes_raw().hex()
        priv_b = ed25519.Ed25519PrivateKey.generate()
        pub_b = priv_b.public_key().public_bytes_raw().hex()
        ts = int(time.time())

        comm_a = WebsocketCommunicator(TrackerConsumer.as_asgi(), "/ws/tracker/")
        comm_b = WebsocketCommunicator(TrackerConsumer.as_asgi(), "/ws/tracker/")
        assert (await comm_a.connect())[0]
        assert (await comm_b.connect())[0]

        # Peer A subscribes to two adjacent Hurlingham cells: 69y6z and 69y7b
        await comm_a.send_json_to({
            "type": "register",
            "peer_id": pub_a,
            "geohash": "69y6z12",
            "geohashes": ["69y6z12", "69y7b00"],
            "timestamp": ts,
            "signature": _sign(pub_a, "69y6z12", ts, priv_a),
        })
        resp_a = await comm_a.receive_json_from()
        assert resp_a["type"] == "peer_list"
        assert resp_a["peers"] == []

        # Peer B joins ONLY the second cell (69y7b99) and must discover Peer A
        await comm_b.send_json_to({
            "type": "register",
            "peer_id": pub_b,
            "geohash": "69y7b99",
            "timestamp": ts,
            "signature": _sign(pub_b, "69y7b99", ts, priv_b),
        })
        resp_b = await comm_b.receive_json_from()
        assert resp_b["type"] == "peer_list"
        assert any(p["peer_id"] == pub_a for p in resp_b["peers"])

        # Peer A receives peer_joined from the shared cell
        joined = await comm_a.receive_json_from()
        assert joined["type"] == "peer_joined"
        assert joined["peer_id"] == pub_b

        # Exceeding max 9 cells must be rejected with INVALID_GEOHASH
        too_many = [f"69y6{c}" for c in "0123456789"]
        await comm_a.send_json_to({
            "type": "register",
            "peer_id": pub_a,
            "geohash": "69y60",
            "geohashes": too_many,
            "timestamp": ts,
            "signature": _sign(pub_a, "69y60", ts, priv_a),
        })
        err_resp = await comm_a.receive_json_from()
        assert err_resp["type"] == "error"
        assert err_resp["code"] == "INVALID_GEOHASH"

        await comm_a.disconnect()
        await comm_b.disconnect()

    asyncio.run(_run())


def test_tracker_origin_validation_enforced():
    async def _run():
        reset_ephemeral_state()
        with override_settings(
            TRACKER_ALLOWED_ORIGINS=["https://handshake.cacrespo.xyz", "https://hurlingham.xyz"]
        ):
            # Disallowed origin is rejected on connect
            bad_comm = WebsocketCommunicator(
                TrackerConsumer.as_asgi(),
                "/ws/tracker/",
                headers=[(b"origin", b"https://evil.example")],
            )
            connected, close_code = await bad_comm.connect()
            assert connected is False
            assert close_code == 4403

            # Allowed origin connects cleanly
            good_comm = WebsocketCommunicator(
                TrackerConsumer.as_asgi(),
                "/ws/tracker/",
                headers=[(b"origin", b"https://hurlingham.xyz")],
            )
            connected_ok, _ = await good_comm.connect()
            assert connected_ok is True
            await good_comm.disconnect()

    asyncio.run(_run())


def test_tracker_rate_limiting_and_payload_cap():
    async def _run():
        reset_ephemeral_state()
        priv = ed25519.Ed25519PrivateKey.generate()
        pub = priv.public_key().public_bytes_raw().hex()
        ts = int(time.time())

        with override_settings(
            TRACKER_REGISTER_RATE_LIMIT=2,
            TRACKER_MAX_PAYLOAD_BYTES=1024,
        ):
            comm = WebsocketCommunicator(TrackerConsumer.as_asgi(), "/ws/tracker/")
            assert (await comm.connect())[0]

            # Oversized payload rejected before JSON parsing
            await comm.send_to(text_data="x" * 2048)
            resp_big = await comm.receive_json_from()
            assert resp_big["type"] == "error"
            assert resp_big["code"] == "PAYLOAD_TOO_LARGE"

            # First two register calls succeed, third is rate-limited
            payload = {
                "type": "register",
                "peer_id": pub,
                "geohash": "69y6z",
                "timestamp": ts,
                "signature": _sign(pub, "69y6z", ts, priv),
            }
            for _ in range(2):
                await comm.send_json_to(payload)
                r = await comm.receive_json_from()
                assert r["type"] == "peer_list"

            await comm.send_json_to(payload)
            r_limited = await comm.receive_json_from()
            assert r_limited["type"] == "error"
            assert r_limited["code"] == "RATE_LIMITED"

            await comm.disconnect()

    asyncio.run(_run())


def test_tracker_healthz_endpoint():
    reset_ephemeral_state()
    client = Client()
    resp = client.get("/healthz")
    assert resp.status_code == 200
    data = resp.json()
    assert data["status"] == "ok"
    assert data["service"] == "handshake-space-time-tracker"
    assert isinstance(data["active_peers"], int)
    assert isinstance(data["active_rooms"], int)
    assert isinstance(data["uptime_seconds"], int)

