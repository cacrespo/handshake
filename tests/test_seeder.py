"""Unit and integration tests for the optional 24/7 headless community seeder (Issue #61)."""

from __future__ import annotations

import asyncio
import importlib.util
import json
import os
import re
import stat
import time
from typing import Any

import pytest
from cryptography.hazmat.primitives.asymmetric import ed25519
from typer.testing import CliRunner

from strata.seeder import (
    CommunitySeederNode,
    SeederConfig,
    SeederProtocol,
    SeederStore,
    load_or_create_keyfile,
    parse_geohashes,
    sign_wire_message,
    verify_wire_message,
)
from strata.seeder.cli import seeder_app

HAS_AIORTC = importlib.util.find_spec("aiortc") is not None


def _make_signed_wire_msg(
    priv_key: ed25519.Ed25519PrivateKey | None = None,
    *,
    geohash: str = "69y6z12",
    text: str = "Panadería artesanal en Hurlingham — ¡abierto!",
    timestamp: int | None = None,
    lat: float = -34.5885,
    lon: float = -58.6365,
    parent_signature: str | None = None,
) -> tuple[dict[str, Any], ed25519.Ed25519PrivateKey]:
    if priv_key is None:
        priv_key = ed25519.Ed25519PrivateKey.generate()
    pub_hex = priv_key.public_key().public_bytes_raw().hex()
    ts = int(time.time()) if timestamp is None else int(timestamp)
    msg = {
        "version": "1.0",
        "header": {
            "author_pk": pub_hex,
            "parent_signature": parent_signature,
        },
        "anchor": {
            "timestamp": ts,
            "geohash": geohash,
            "coordinates": {"lat": lat, "lon": lon},
        },
        "content": {
            "text": text,
        },
    }
    return sign_wire_message(msg, priv_key), priv_key


# ---------------------------------------------------------------------------
# 1. Config, Keyfile & CLI
# ---------------------------------------------------------------------------


def test_parse_geohashes_and_config_env(monkeypatch, tmp_path):
    assert parse_geohashes(" 69Y6Z, 69y7b , 69y6z ") == ["69y6z", "69y7b"]

    with pytest.raises(ValueError):
        parse_geohashes("")
    with pytest.raises(ValueError):
        parse_geohashes("69y6z;drop")
    with pytest.raises(ValueError):
        parse_geohashes(",".join(f"69y6{i}" for i in range(10)))

    monkeypatch.setenv("HANDSHAKE_TRACKER_URL", "wss://handshake.cacrespo.xyz/ws/tracker/")
    monkeypatch.setenv("HANDSHAKE_SEEDER_GEOHASHES", "69y6z,69y7b")
    monkeypatch.setenv("HANDSHAKE_SEEDER_MAX_MESSAGES", "2500")
    monkeypatch.setenv("HANDSHAKE_SEEDER_RETENTION_DAYS", "45")
    monkeypatch.setenv("HANDSHAKE_SEEDER_MAX_PER_AUTHOR_PER_EPOCH", "50")
    monkeypatch.setenv("HANDSHAKE_SEEDER_KEY_FILE", str(tmp_path / "node.key"))
    monkeypatch.setenv("HANDSHAKE_SEEDER_DB_PATH", str(tmp_path / "node.duckdb"))

    cfg = SeederConfig.from_env()
    assert cfg.tracker_url == "wss://handshake.cacrespo.xyz/ws/tracker/"
    assert cfg.geohashes == ["69y6z", "69y7b"]
    assert cfg.max_messages == 2500
    assert cfg.retention_days == 45
    assert cfg.max_per_author_per_epoch == 50


def test_portable_keyfile_creation_and_reload(tmp_path):
    key_path = tmp_path / "keys" / "seeder.key"
    priv1, pub1 = load_or_create_keyfile(str(key_path))
    assert key_path.exists()
    assert len(pub1) == 64

    mode = stat.S_IMODE(os.stat(key_path).st_mode)
    assert mode == 0o600

    raw = json.loads(key_path.read_text(encoding="utf-8"))
    assert raw["public_key"] == pub1
    assert len(raw["private_key"]) == 64

    priv2, pub2 = load_or_create_keyfile(str(key_path))
    assert pub2 == pub1
    assert priv2.private_bytes_raw() == priv1.private_bytes_raw()


def test_seeder_cli_help():
    runner = CliRunner()
    res = runner.invoke(
        seeder_app,
        ["--help"],
        env={"NO_COLOR": "1", "TERM": "dumb", "COLUMNS": "120"},
    )
    assert res.exit_code == 0
    plain = re.sub(r"\x1b\[[0-9;]*m", "", res.output)
    assert "--tracker-url" in plain
    assert "--geohashes" in plain
    assert "--max-messages" in plain
    assert "--retention-days" in plain
    assert "--key-file" in plain


# ---------------------------------------------------------------------------
# 2. Zero-Trust Wire Verification Pipeline
# ---------------------------------------------------------------------------


def test_verify_wire_message_zero_trust_rules():
    valid_msg, _ = _make_signed_wire_msg(
        text="Café de especialidad en Av. Jauretche — ñandú",
        timestamp=946684800,  # Year 2000 declarative time must pass
    )
    ok, reason = verify_wire_message(valid_msg)
    assert ok is True, reason

    # Future declarative timestamp (2050) must also pass
    future_msg, _ = _make_signed_wire_msg(timestamp=2524608000)
    assert verify_wire_message(future_msg)[0] is True

    # Tampered text fails cryptographic verification
    tampered = json.loads(json.dumps(valid_msg))
    tampered["content"]["text"] = "Texto alterado"
    ok_t, reason_t = verify_wire_message(tampered)
    assert ok_t is False
    assert reason_t == "INVALID_SIGNATURE"

    # Closed schema: unrecognized top-level field rejected
    smuggled = json.loads(json.dumps(valid_msg))
    smuggled["is_local"] = True
    ok_s, reason_s = verify_wire_message(smuggled)
    assert ok_s is False
    assert reason_s.startswith("UNRECOGNIZED_TOP_LEVEL_FIELDS")

    # Closed schema: unrecognized nested field rejected
    smuggled_nested = json.loads(json.dumps(valid_msg))
    smuggled_nested["header"]["bot_cmd"] = "exec"
    ok_n, reason_n = verify_wire_message(smuggled_nested)
    assert ok_n is False
    assert reason_n.startswith("UNRECOGNIZED_HEADER_FIELDS")

    # Hard 64 KB cap rejected
    ok_big, reason_big = verify_wire_message(valid_msg, raw_size_bytes=65 * 1024)
    assert ok_big is False
    assert reason_big == "PAYLOAD_TOO_LARGE"


# ---------------------------------------------------------------------------
# 3. Sovereign Store: Cell Filter, Per-Author Spam Cap & Metabolism Immunity
# ---------------------------------------------------------------------------


def test_store_cell_filtering_and_per_author_epoch_spam_cap():
    store = SeederStore(
        db_path=":memory:",
        geohashes=["69y6z", "69y7b"],
        max_messages=100,
        retention_days=0,
        max_per_author_per_epoch=2,
    )
    try:
        # Message outside seeded cells is rejected
        outside_msg, _ = _make_signed_wire_msg(geohash="dr5reg6", text="NYC message")
        r_out = store.ingest_wire_message(outside_msg)
        assert r_out.accepted is False
        assert r_out.reason == "OUT_OF_SEEDED_CELLS"

        # Same author posts 2 messages in May 2026 -> accepted; 3rd -> rejected by spam cap
        author = ed25519.Ed25519PrivateKey.generate()
        may_ts = 1777680000  # 2026-05-02 UTC
        m1, _ = _make_signed_wire_msg(author, geohash="69y6z11", text="Post 1", timestamp=may_ts)
        m2, _ = _make_signed_wire_msg(author, geohash="69y7b22", text="Post 2", timestamp=may_ts + 60)
        m3, _ = _make_signed_wire_msg(author, geohash="69y6z33", text="Post 3", timestamp=may_ts + 120)

        assert store.ingest_wire_message(m1).accepted is True
        # Duplicate is ignored cleanly
        dup = store.ingest_wire_message(m1)
        assert dup.accepted is False and dup.duplicate is True

        assert store.ingest_wire_message(m2).accepted is True

        r3 = store.ingest_wire_message(m3)
        assert r3.accepted is False
        assert r3.reason == "AUTHOR_EPOCH_QUOTA_EXCEEDED"

        # Same author in a different epoch (June 2026) is accepted
        june_ts = 1780358400  # 2026-06-02 UTC
        m_june, _ = _make_signed_wire_msg(author, geohash="69y6z44", text="June post", timestamp=june_ts)
        assert store.ingest_wire_message(m_june).accepted is True

        # Adding the author to trusted_handshakes exempts them from the local spam cap
        store.add_trusted_author(author.public_key().public_bytes_raw().hex(), alias="Vecino")
        assert store.ingest_wire_message(m3).accepted is True
    finally:
        store.close()


def test_store_metabolism_ttl_and_fifo_respect_pin_and_trust_immunity():
    now_ts = 1_800_000_000
    old_ts = now_ts - (40 * 86400)  # 40 days old (> 30d retention)
    recent_ts = now_ts - (2 * 86400)

    store = SeederStore(
        db_path=":memory:",
        geohashes=["69y6z"],
        max_messages=3,
        retention_days=30,
        max_per_author_per_epoch=0,
    )
    try:
        trusted_key = ed25519.Ed25519PrivateKey.generate()
        store.add_trusted_author(trusted_key.public_key().public_bytes_raw().hex(), alias="Comercio")

        # 1. Old pinned message (IMMUNE to TTL and FIFO)
        m_pinned, _ = _make_signed_wire_msg(geohash="69y6z01", text="Pinned old", timestamp=old_ts)
        assert store.ingest_wire_message(m_pinned, is_pinned=True, now_ts=now_ts).accepted is True

        # 2. Old trusted-author message (IMMUNE to TTL and FIFO)
        m_trusted, _ = _make_signed_wire_msg(
            trusted_key, geohash="69y6z02", text="Trusted old", timestamp=old_ts + 10
        )
        assert store.ingest_wire_message(m_trusted, now_ts=now_ts).accepted is True

        # 3. Three recent normal messages -> pushes total to 5 (> max_messages=3), so oldest normal evicted
        normals = []
        for idx in range(3):
            m, _ = _make_signed_wire_msg(
                geohash="69y6z10",
                text=f"Recent {idx}",
                timestamp=recent_ts + idx * 100,
            )
            assert store.ingest_wire_message(m, now_ts=now_ts).accepted is True
            normals.append(m)

        sigs = store.list_all_signatures()
        # Immune messages survive despite being oldest & past TTL
        assert m_pinned["header"]["signature"] in sigs
        assert m_trusted["header"]["signature"] in sigs
        # Newest normal survives; oldest two normals evicted by FIFO cap (max_messages=3)
        assert normals[2]["header"]["signature"] in sigs
        assert normals[0]["header"]["signature"] not in sigs
        assert normals[1]["header"]["signature"] not in sigs
        assert store.count_messages() == 3

        # Advance time 35 days -> TTL evicts the remaining normal message, immune ones remain!
        stats = store.run_metabolism(now_ts=now_ts + 35 * 86400)
        assert stats["ttl_deleted"] == 1
        assert stats["remaining"] == 2
        final_sigs = store.list_all_signatures()
        assert m_pinned["header"]["signature"] in final_sigs
        assert m_trusted["header"]["signature"] in final_sigs
    finally:
        store.close()


# ---------------------------------------------------------------------------
# 4. SeederProtocol: Tracker Register + 3-Step `handshake-sync` Negotiation
# ---------------------------------------------------------------------------


def test_protocol_register_and_3step_inventory_sync(tmp_path):
    cfg = SeederConfig(
        tracker_url="wss://handshake.cacrespo.xyz/ws/tracker/",
        geohashes=["69y6z", "69y7b"],
        max_messages=100,
        retention_days=0,
        key_file=str(tmp_path / "seeder.key"),
        db_path=":memory:",
    )
    priv, peer_id = load_or_create_keyfile(cfg.key_file)
    store = SeederStore(db_path=":memory:", geohashes=cfg.geohashes, retention_days=0)
    proto = SeederProtocol(cfg, store, priv, peer_id)

    try:
        # 1. Verify Tracker REGISTER signature & multi-cell payload
        reg = proto.build_register_payload(timestamp=1_750_000_000)
        assert reg["type"] == "register"
        assert reg["peer_id"] == peer_id
        assert reg["geohash"] == "69y6z"
        assert reg["geohashes"] == ["69y6z", "69y7b"]
        challenge = f"REGISTER:{peer_id}:69y6z:1750000000".encode("utf-8")
        priv.public_key().verify(bytes.fromhex(reg["signature"]), challenge)

        # Pre-seed 1 valid message in seeder store
        seeded_msg, _ = _make_signed_wire_msg(geohash="69y6z55", text="Aviso vecinal")
        assert store.ingest_wire_message(seeded_msg).accepted is True
        seeded_sig = seeded_msg["header"]["signature"]

        # 2. Initial inventories include seeded_sig in 69y6z
        invs = proto.build_initial_inventories()
        assert len(invs) == 2
        assert invs[0]["geohash"] == "69y6z"
        assert seeded_sig in invs[0]["signatures"]

        # 3. Remote peer sends inventory containing 1 known sig + 1 missing sig
        new_msg, _ = _make_signed_wire_msg(geohash="69y7b44", text="Ferretería abierta")
        new_sig = new_msg["header"]["signature"]
        res_inv = proto.handle_datachannel_message(
            json.dumps({"type": "inventory", "geohash": "69y7b", "signatures": [seeded_sig, new_sig]}),
            remote_peer_id="peer_browser",
        )
        assert len(res_inv.outbound_frames) == 1
        assert res_inv.outbound_frames[0] == {
            "type": "request_missing",
            "signatures": [new_sig],
        }

        # 4. Remote peer sends sync_response containing 1 valid message + 1 forged message
        forged = json.loads(json.dumps(new_msg))
        forged["content"]["text"] = "Tampered!"
        res_sync = proto.handle_datachannel_message(
            json.dumps({"type": "sync_response", "messages": [new_msg, forged]}),
            remote_peer_id="peer_browser",
        )
        assert len(res_sync.newly_ingested) == 1
        assert res_sync.newly_ingested[0]["header"]["signature"] == new_sig
        assert res_sync.rejected_count == 1
        assert store.has_signature(new_sig) is True

        # 5. Another peer requests_missing [seeded_sig, new_sig] -> seeder delivers verbatim wire msgs
        res_req = proto.handle_datachannel_message(
            json.dumps({"type": "request_missing", "signatures": [seeded_sig, new_sig]}),
            remote_peer_id="peer_newcomer",
        )
        delivered = [m for frame in res_req.outbound_frames for m in frame["messages"]]
        delivered_sigs = {m["header"]["signature"] for m in delivered}
        assert delivered_sigs == {seeded_sig, new_sig}
        # All delivered messages strictly pass closed-schema verification
        for msg in delivered:
            assert verify_wire_message(msg)[0] is True
    finally:
        store.close()


# ---------------------------------------------------------------------------
# 5. Live End-to-End WebRTC DataChannel (`handshake-sync`) Integration Test
# ---------------------------------------------------------------------------


@pytest.mark.skipif(not HAS_AIORTC, reason="Optional seeder runtime dependency aiortc not installed")
def test_live_webrtc_datachannel_sync_between_two_nodes(tmp_path):
    """
    Establishes a real local aiortc WebRTC RTCPeerConnection + `handshake-sync`
    RTCDataChannel between two CommunitySeederNode instances over an in-memory
    signaling relay and verifies zero-trust 3-step inventory sync end-to-end.
    """

    async def _run() -> None:
        cfg_a = SeederConfig(
            tracker_url="ws://localhost:8000/ws/tracker/",
            geohashes=["69y6z"],
            retention_days=0,
            key_file=str(tmp_path / "a.key"),
            db_path=str(tmp_path / "a.duckdb"),
            stun_servers=[],
        )
        cfg_b = SeederConfig(
            tracker_url="ws://localhost:8000/ws/tracker/",
            geohashes=["69y6z"],
            retention_days=0,
            key_file=str(tmp_path / "b.key"),
            db_path=str(tmp_path / "b.duckdb"),
            stun_servers=[],
        )

        node_a = CommunitySeederNode(cfg_a)
        node_b = CommunitySeederNode(cfg_b)

        # Pre-seed node A with a signed neighborhood message
        msg_a, _ = _make_signed_wire_msg(
            geohash="69y6z77",
            text="Turno farmacia Hurlingham centro — 24hs",
        )
        sig_a = msg_a["header"]["signature"]
        assert node_a.store.ingest_wire_message(msg_a).accepted is True
        assert node_b.store.count_messages() == 0

        nodes = {node_a.peer_id: node_a, node_b.peer_id: node_b}

        # Wire an in-memory Tracker signaling relay between node_a and node_b
        async def make_ws_relay(sender_id: str):
            async def _send(payload: dict[str, Any]) -> None:
                if payload.get("type") == "signal":
                    target = payload["target"]
                    target_node = nodes.get(target)
                    if target_node is not None:
                        asyncio.create_task(
                            target_node.handle_tracker_event(
                                {
                                    "type": "signal",
                                    "sender": sender_id,
                                    "signal": payload["signal"],
                                }
                            )
                        )

            return _send

        node_a._send_ws = await make_ws_relay(node_a.peer_id)  # type: ignore[method-assign]
        node_b._send_ws = await make_ws_relay(node_b.peer_id)  # type: ignore[method-assign]

        try:
            # Announce each peer to the other (exactly as Tracker peer_list / peer_joined does)
            await node_a.handle_tracker_event(
                {"type": "peer_list", "peers": [{"peer_id": node_b.peer_id, "geohash": "69y6z"}]}
            )
            await node_b.handle_tracker_event(
                {"type": "peer_joined", "peer_id": node_a.peer_id, "geohash": "69y6z"}
            )

            # Wait up to 8 seconds for real WebRTC ICE + DTLS + SCTP + 3-step sync to complete
            deadline = asyncio.get_running_loop().time() + 8.0
            while asyncio.get_running_loop().time() < deadline:
                if node_b.store.has_signature(sig_a):
                    break
                await asyncio.sleep(0.1)

            assert node_b.store.has_signature(sig_a) is True
            synced = node_b.store.get_wire_messages_by_signatures([sig_a])
            assert len(synced) == 1
            assert synced[0]["content"]["text"] == "Turno farmacia Hurlingham centro — 24hs"
        finally:
            await node_a.shutdown()
            await node_b.shutdown()

    asyncio.run(_run())
