"""24/7 headless WebSocket + WebRTC (`handshake-sync`) community seeder node."""

from __future__ import annotations

import asyncio
import json
import logging
import signal
from typing import Any

from strata.seeder.config import SeederConfig
from strata.seeder.protocol import SeederProtocol
from strata.seeder.store import SeederStore
from strata.seeder.verify import load_or_create_keyfile

logger = logging.getLogger("strata.seeder.node")

DATA_CHANNEL_LABEL = "handshake-sync"


def _require_runtime_deps():
    """Lazily imports optional runtime dependencies (`websockets`, `aiortc`)."""
    try:
        import websockets
        from aiortc import (
            RTCConfiguration,
            RTCIceServer,
            RTCPeerConnection,
            RTCSessionDescription,
        )
        from aiortc.sdp import candidate_from_sdp
    except ImportError as exc:
        raise RuntimeError(
            "Missing optional seeder runtime dependencies (`websockets`, `aiortc`). "
            "Install them with: uv sync --extra seeder"
        ) from exc
    return (
        websockets,
        RTCConfiguration,
        RTCIceServer,
        RTCPeerConnection,
        RTCSessionDescription,
        candidate_from_sdp,
    )


class CommunitySeederNode:
    """
    Headless sovereign Handshake peer that connects to a Space-Time Tracker over WebSocket,
    negotiates direct WebRTC DataChannels (`handshake-sync`) with browser/native peers,
    and custodies verified messages for configured Geohash cells under local metabolism.

    Preserves Invariant 3: the Tracker remains 100% ephemeral; this seeder is an independent
    client peer with its own Ed25519 keypair and local DuckDB database.
    """

    def __init__(self, config: SeederConfig) -> None:
        self.config = config
        self.private_key, self.peer_id = load_or_create_keyfile(config.key_file)
        self.store = SeederStore(
            db_path=config.db_path,
            geohashes=config.geohashes,
            max_messages=config.max_messages,
            retention_days=config.retention_days,
            max_per_author_per_epoch=config.max_per_author_per_epoch,
        )
        self.protocol = SeederProtocol(
            config=self.config,
            store=self.store,
            private_key=self.private_key,
            peer_id=self.peer_id,
        )

        self._ws: Any = None
        self._pcs: dict[str, Any] = {}
        self._dcs: dict[str, Any] = {}
        self._pending_candidates: dict[str, list[dict[str, Any]]] = {}
        self._stop_event = asyncio.Event()
        self._metabolism_task: asyncio.Task[None] | None = None

    def request_stop(self) -> None:
        self._stop_event.set()

    async def run(self) -> None:
        """Runs the seeder node until stopped via SIGINT/SIGTERM or request_stop()."""
        websockets, *_ = _require_runtime_deps()

        logger.info(
            "Starting Handshake Community Seeder peer_id=%s cells=%s tracker=%s db=%s",
            self.peer_id[:16],
            ",".join(self.config.geohashes),
            self.config.tracker_url,
            self.config.db_path,
        )
        # Initial metabolism pass on startup
        self.store.run_metabolism()
        self._metabolism_task = asyncio.create_task(self._metabolism_loop())

        backoff = self.config.reconnect_delay
        try:
            while not self._stop_event.is_set():
                try:
                    connect_kwargs: dict[str, Any] = {"ping_interval": 20, "ping_timeout": 20}
                    if self.config.origin:
                        connect_kwargs["origin"] = self.config.origin

                    logger.info("Connecting to Tracker: %s", self.config.tracker_url)
                    async with websockets.connect(self.config.tracker_url, **connect_kwargs) as ws:
                        self._ws = ws
                        backoff = self.config.reconnect_delay
                        await self._send_ws(self.protocol.build_register_payload())
                        logger.info(
                            "Registered seeder with Tracker for cells: %s (stored=%d)",
                            ",".join(self.config.geohashes),
                            self.store.count_messages(),
                        )
                        await self._ws_listen_loop(ws)
                except asyncio.CancelledError:
                    break
                except Exception as exc:
                    if self._stop_event.is_set():
                        break
                    logger.warning(
                        "Tracker connection closed/failed (%s). Reconnecting in %.1fs...",
                        exc,
                        backoff,
                    )
                finally:
                    self._ws = None
                    await self._cleanup_all_peers()

                if not self._stop_event.is_set():
                    try:
                        await asyncio.wait_for(self._stop_event.wait(), timeout=backoff)
                    except asyncio.TimeoutError:
                        pass
                    backoff = min(backoff * 2.0, 60.0)
        finally:
            await self.shutdown()

    async def shutdown(self) -> None:
        """Cleanly closes all WebRTC connections, background tasks, and DuckDB store."""
        self._stop_event.set()
        if self._metabolism_task and not self._metabolism_task.done():
            self._metabolism_task.cancel()
            try:
                await self._metabolism_task
            except asyncio.CancelledError:
                pass
        await self._cleanup_all_peers()
        if self._ws is not None:
            try:
                await self._ws.close()
            except Exception:
                pass
            self._ws = None
        self.store.close()
        logger.info("Community Seeder stopped cleanly.")

    async def _metabolism_loop(self) -> None:
        while not self._stop_event.is_set():
            try:
                await asyncio.wait_for(
                    self._stop_event.wait(), timeout=self.config.metabolism_interval
                )
            except asyncio.TimeoutError:
                self.store.run_metabolism()

    async def _send_ws(self, payload: dict[str, Any]) -> None:
        if self._ws is None:
            return
        try:
            await self._ws.send(json.dumps(payload, separators=(",", ":")))
        except Exception as exc:
            logger.debug("WebSocket send error: %s", exc)

    async def _ws_listen_loop(self, ws: Any) -> None:
        while not self._stop_event.is_set():
            recv_task = asyncio.create_task(ws.recv())
            stop_task = asyncio.create_task(self._stop_event.wait())
            done, pending = await asyncio.wait(
                {recv_task, stop_task}, return_when=asyncio.FIRST_COMPLETED
            )
            for task in pending:
                task.cancel()
            if stop_task in done:
                return

            raw = recv_task.result()
            if isinstance(raw, bytes):
                raw = raw.decode("utf-8", errors="ignore")
            try:
                data = json.loads(raw)
            except json.JSONDecodeError:
                continue

            await self.handle_tracker_event(data)

    async def handle_tracker_event(self, data: dict[str, Any]) -> None:
        """Handles a parsed JSON message from the Space-Time Tracker."""
        msg_type = data.get("type")

        if msg_type == "peer_list":
            peers = data.get("peers") or []
            logger.info("Tracker peer_list received: %d neighbor(s)", len(peers))
            for peer in peers:
                remote_id = peer.get("peer_id")
                if isinstance(remote_id, str) and self.protocol.should_initiate(remote_id):
                    await self._initiate_peer_connection(remote_id)

        elif msg_type == "peer_joined":
            remote_id = data.get("peer_id")
            if isinstance(remote_id, str) and remote_id != self.peer_id:
                logger.info("Peer joined seeded swarm: %s", remote_id[:12])
                if self.protocol.should_initiate(remote_id):
                    await self._initiate_peer_connection(remote_id)

        elif msg_type == "peer_left":
            remote_id = data.get("peer_id")
            if isinstance(remote_id, str):
                logger.info("Peer left swarm: %s", remote_id[:12])
                await self._cleanup_peer(remote_id)

        elif msg_type == "signal":
            sender = data.get("sender")
            sig = data.get("signal")
            if isinstance(sender, str) and isinstance(sig, dict):
                await self._handle_incoming_signal(sender, sig)

        elif msg_type == "error":
            logger.warning(
                "Tracker error [%s]: %s",
                data.get("code", "UNKNOWN"),
                data.get("message", ""),
            )

    def _create_peer_connection(self, remote_peer_id: str) -> Any:
        _, RTCConfiguration, RTCIceServer, RTCPeerConnection, _, _ = _require_runtime_deps()
        rtc_config = RTCConfiguration(
            iceServers=[RTCIceServer(urls=self.config.stun_servers)]
        )
        pc = RTCPeerConnection(configuration=rtc_config)
        self._pcs[remote_peer_id] = pc

        @pc.on("connectionstatechange")
        async def on_connectionstatechange() -> None:
            state = pc.connectionState
            logger.debug("WebRTC state for %s: %s", remote_peer_id[:12], state)
            if state in ("failed", "closed", "disconnected"):
                await self._cleanup_peer(remote_peer_id)

        return pc

    def _setup_datachannel(self, remote_peer_id: str, dc: Any) -> None:
        self._dcs[remote_peer_id] = dc

        def send_inventories() -> None:
            for frame in self.protocol.build_initial_inventories():
                try:
                    dc.send(json.dumps(frame, separators=(",", ":"), ensure_ascii=False))
                except Exception as exc:
                    logger.debug("Failed sending initial inventory to %s: %s", remote_peer_id[:12], exc)
            logger.info(
                "DataChannel '%s' open with %s — sent %d cell inventory frame(s)",
                dc.label,
                remote_peer_id[:12],
                len(self.config.geohashes),
            )

        @dc.on("open")
        def on_open() -> None:
            send_inventories()

        @dc.on("message")
        def on_message(message: str | bytes) -> None:
            res = self.protocol.handle_datachannel_message(message, remote_peer_id)
            for out_frame in res.outbound_frames:
                if getattr(dc, "readyState", None) == "open":
                    try:
                        dc.send(json.dumps(out_frame, separators=(",", ":"), ensure_ascii=False))
                    except Exception as exc:
                        logger.debug("DataChannel send error to %s: %s", remote_peer_id[:12], exc)

            if res.newly_ingested:
                logger.info(
                    "Ingested %d new verified message(s) from %s (total stored=%d)",
                    len(res.newly_ingested),
                    remote_peer_id[:12],
                    self.store.count_messages(),
                )
                self._relay_to_other_peers(remote_peer_id, res.newly_ingested)

        @dc.on("close")
        def on_close() -> None:
            if self._dcs.get(remote_peer_id) is dc:
                self._dcs.pop(remote_peer_id, None)

        # aiortc remote datachannels may already be open when received in on("datachannel")
        if getattr(dc, "readyState", None) == "open":
            send_inventories()

    def _relay_to_other_peers(
        self, source_peer_id: str, messages: list[dict[str, Any]]
    ) -> None:
        """Forwards newly ingested verified messages to other connected peers."""
        frames = self.protocol.chunk_sync_responses(messages)
        if not frames:
            return
        for peer_id, dc in list(self._dcs.items()):
            if peer_id == source_peer_id:
                continue
            if getattr(dc, "readyState", None) != "open":
                continue
            for frame in frames:
                try:
                    dc.send(json.dumps(frame, separators=(",", ":"), ensure_ascii=False))
                except Exception as exc:
                    logger.debug("Relay send error to %s: %s", peer_id[:12], exc)

    async def _initiate_peer_connection(self, remote_peer_id: str) -> None:
        if remote_peer_id in self._pcs:
            await self._cleanup_peer(remote_peer_id)

        logger.info("Initiating WebRTC offer to peer %s", remote_peer_id[:12])
        pc = self._create_peer_connection(remote_peer_id)
        dc = pc.createDataChannel(DATA_CHANNEL_LABEL)
        self._setup_datachannel(remote_peer_id, dc)

        try:
            offer = await pc.createOffer()
            await pc.setLocalDescription(offer)
            await self._send_ws(
                {
                    "type": "signal",
                    "target": remote_peer_id,
                    "signal": {
                        "sdp": {
                            "type": pc.localDescription.type,
                            "sdp": pc.localDescription.sdp,
                        }
                    },
                }
            )
        except Exception as exc:
            logger.warning("Failed creating WebRTC offer for %s: %s", remote_peer_id[:12], exc)
            await self._cleanup_peer(remote_peer_id)

    async def _handle_incoming_signal(self, sender: str, sig: dict[str, Any]) -> None:
        _, _, _, _, RTCSessionDescription, candidate_from_sdp = _require_runtime_deps()
        pc = self._pcs.get(sender)

        sdp_data = sig.get("sdp")
        if pc is not None and isinstance(sdp_data, dict) and sdp_data.get("type") == "offer":
            await self._cleanup_peer(sender)
            pc = None

        if pc is None:
            pc = self._create_peer_connection(sender)

            @pc.on("datachannel")
            def on_datachannel(channel: Any) -> None:
                logger.info("Received remote DataChannel '%s' from %s", channel.label, sender[:12])
                self._setup_datachannel(sender, channel)

        try:
            if isinstance(sdp_data, dict) and "sdp" in sdp_data and "type" in sdp_data:
                desc = RTCSessionDescription(sdp=sdp_data["sdp"], type=sdp_data["type"])
                await pc.setRemoteDescription(desc)

                if desc.type == "offer":
                    answer = await pc.createAnswer()
                    await pc.setLocalDescription(answer)
                    await self._send_ws(
                        {
                            "type": "signal",
                            "target": sender,
                            "signal": {
                                "sdp": {
                                    "type": pc.localDescription.type,
                                    "sdp": pc.localDescription.sdp,
                                }
                            },
                        }
                    )

                queued = self._pending_candidates.pop(sender, [])
                for cand_dict in queued:
                    await self._apply_ice_candidate(pc, cand_dict, candidate_from_sdp)

            elif "candidate" in sig:
                cand_dict = sig["candidate"]
                if isinstance(cand_dict, dict):
                    if pc.remoteDescription is not None:
                        await self._apply_ice_candidate(pc, cand_dict, candidate_from_sdp)
                    else:
                        self._pending_candidates.setdefault(sender, []).append(cand_dict)
        except Exception as exc:
            logger.warning("Failed handling WebRTC signal from %s: %s", sender[:12], exc)
            self._pending_candidates.pop(sender, None)

    async def _apply_ice_candidate(
        self, pc: Any, cand_dict: dict[str, Any], candidate_from_sdp: Any
    ) -> None:
        raw_cand = cand_dict.get("candidate", "")
        if not raw_cand:
            await pc.addIceCandidate(None)
            return
        sdp_part = raw_cand.split(":", 1)[1] if raw_cand.startswith("candidate:") else raw_cand
        cand = candidate_from_sdp(sdp_part)
        cand.sdpMid = cand_dict.get("sdpMid")
        cand.sdpMLineIndex = cand_dict.get("sdpMLineIndex")
        await pc.addIceCandidate(cand)

    async def _cleanup_peer(self, remote_peer_id: str) -> None:
        self._pending_candidates.pop(remote_peer_id, None)
        dc = self._dcs.pop(remote_peer_id, None)
        if dc is not None:
            try:
                dc.close()
            except Exception:
                pass
        pc = self._pcs.pop(remote_peer_id, None)
        if pc is not None:
            try:
                await pc.close()
            except Exception:
                pass

    async def _cleanup_all_peers(self) -> None:
        for peer_id in list(self._pcs.keys()):
            await self._cleanup_peer(peer_id)


def run_seeder_sync(config: SeederConfig) -> None:
    """Runs CommunitySeederNode synchronously with clean SIGINT/SIGTERM signal handling."""
    node = CommunitySeederNode(config)

    async def _runner() -> None:
        loop = asyncio.get_running_loop()
        for sig_num in (signal.SIGINT, signal.SIGTERM):
            try:
                loop.add_signal_handler(sig_num, node.request_stop)
            except NotImplementedError:
                pass
        await node.run()

    asyncio.run(_runner())
