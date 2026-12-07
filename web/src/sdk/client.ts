import nacl from "tweetnacl";
import {
  canonicalStringify,
  encodeGeohash,
  exportKeyData,
  getMessageGeohash,
  getMessageTimestamp,
  getSeedFromKeyPair,
  loadKeyPair,
  signTrackerRegistration,
  toHex,
  utf8ToBytes,
  verifyMessage,
  MAX_MESSAGE_SIZE_BYTES,
} from "../utils";
import {
  diffInventory,
  filterSignaturesByGeohash,
  findGraffitisBySignatures,
  processIncomingGraffitis,
  type InventoryMessage,
} from "../sync";
import {
  DB_NAME,
  deleteContact,
  deleteMessages,
  getAllMessages,
  getContacts,
  initDB,
  normalizeMessageRecord,
  saveContact,
  saveMessage as dbSaveMessage,
  saveMessages as dbSaveMessages,
  togglePin as dbTogglePin,
  type HandshakeMessage,
} from "../storage/db";
import type {
  ClientEventMap,
  ConnectionStatus,
  HandshakeClientConfig,
  LogEntry,
  PeerInfo,
  PortableKeyData,
  PublishInput,
  QueryFilter,
  ThreadNode,
} from "./types";

const DEFAULT_ICE_SERVERS: RTCIceServer[] = [
  { urls: "stun:stun.l.google.com:19302" },
];

/**
 * Resolves the default Space-Time Tracker WebSocket URL:
 * 1. Explicit `trackerUrl` config if non-empty.
 * 2. Auto-detects `wss://` vs `ws://` from `window.location` when served over a non-local host.
 * 3. Falls back to `ws://localhost:8000/ws/tracker/` for local development.
 */
export function resolveDefaultTrackerUrl(explicitUrl?: string): string {
  if (explicitUrl && explicitUrl.trim()) {
    return explicitUrl.trim();
  }
  if (typeof window !== "undefined" && window.location && window.location.host) {
    const { protocol, host, hostname } = window.location;
    if (hostname && hostname !== "localhost" && hostname !== "127.0.0.1") {
      const wsProto = protocol === "https:" ? "wss:" : "ws:";
      return `${wsProto}//${host}/ws/tracker/`;
    }
  }
  return "ws://localhost:8000/ws/tracker/";
}

function safeStorageGet(key: string): string | null {
  try {
    if (typeof localStorage !== "undefined") {
      return localStorage.getItem(key);
    }
  } catch {
    // Ignore restricted storage environments
  }
  return null;
}

function safeStorageSet(key: string, value: string): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(key, value);
    }
  } catch {
    // Ignore restricted storage environments
  }
}

/**
 * Strips local IndexedDB index metadata (`is_local`, `is_pinned`, top-level `signature`/`geohash`/etc.)
 * so only the strict closed Handshake Protocol v1.0 wire payload (`version`, `header`, `anchor`, `content`)
 * is transmitted over P2P DataChannels or passed to `verifyMessage`.
 */
export function toWireMessage(msg: any): Record<string, any> {
  return {
    version: msg.version || "1.0",
    header: msg.header,
    anchor: msg.anchor,
    content: msg.content,
  };
}

/**
 * Headless, framework-agnostic Handshake P2P client SDK.
 *
 * Enforces all 5 architectural invariants:
 * 1. Sovereign Ed25519 identity & RFC 8785 canonical signing.
 * 2. Closed v1.0 schema, 64 KB hard payload cap, and zero-trust verification.
 * 3. Ephemeral Tracker signaling only (zero server persistence).
 * 4. Local-first IndexedDB persistence with pin/trusted-contact eviction immunity.
 * 5. Direct WebRTC DataChannel (`handshake-sync`) 3-step inventory negotiation.
 */
export class HandshakeClient {
  private readonly trackerUrl: string;
  private readonly storageName: string;
  private readonly keyPrefix: string;
  private readonly iceServers: RTCIceServer[];
  private readonly maxMessages: number | undefined;
  private readonly WebSocketCtor: typeof WebSocket | undefined;
  private readonly RTCPeerConnectionCtor: typeof RTCPeerConnection | undefined;

  private publicKey = "";
  private secretSeedHex = "";
  private geohashes: string[] = [];
  private status: ConnectionStatus = "disconnected";
  private initialized = false;

  private messagesBySig = new Map<string, HandshakeMessage>();
  private pinnedSignatures = new Set<string>();
  private trustedPeers = new Set<string>();
  private mutedPeers = new Set<string>();
  private peers: PeerInfo[] = [];

  private ws: WebSocket | null = null;
  private pcs = new Map<string, RTCPeerConnection>();
  private dataChannels = new Map<string, RTCDataChannel>();
  private pendingCandidates = new Map<string, RTCIceCandidateInit[]>();

  private listeners: {
    [K in keyof ClientEventMap]: Set<ClientEventMap[K]>;
  } = {
    message: new Set(),
    peers: new Set(),
    status: new Set(),
    error: new Set(),
    log: new Set(),
  };

  constructor(config: HandshakeClientConfig = {}) {
    this.trackerUrl = resolveDefaultTrackerUrl(config.trackerUrl);
    this.storageName = config.storageName || DB_NAME;
    this.keyPrefix = config.identityStorageKeyPrefix || "handshake";
    this.iceServers = config.iceServers || DEFAULT_ICE_SERVERS;
    this.maxMessages = config.maxMessages;
    this.WebSocketCtor =
      config.WebSocketImpl ||
      (typeof WebSocket !== "undefined" ? WebSocket : undefined);
    this.RTCPeerConnectionCtor =
      config.RTCPeerConnectionImpl ||
      (typeof RTCPeerConnection !== "undefined" ? RTCPeerConnection : undefined);

    if (Array.isArray(config.geohashes) && config.geohashes.length > 0) {
      this.geohashes = this.normalizeGeohashList(config.geohashes);
    }

    this.ensureIdentityLoaded();
    this.loadMutedFromStorage();
  }

  // -------------------- Event Bus --------------------

  on<K extends keyof ClientEventMap>(event: K, handler: ClientEventMap[K]): () => void {
    this.listeners[event].add(handler);
    return () => this.off(event, handler);
  }

  off<K extends keyof ClientEventMap>(event: K, handler: ClientEventMap[K]): void {
    this.listeners[event].delete(handler);
  }

  private emit<K extends keyof ClientEventMap>(
    event: K,
    ...args: Parameters<ClientEventMap[K]>
  ): void {
    for (const handler of this.listeners[event]) {
      try {
        (handler as (...a: any[]) => void)(...args);
      } catch (err) {
        console.error(`[HandshakeClient] listener error for '${event}':`, err);
      }
    }
  }

  private emitLog(text: string, type: LogEntry["type"] = "info"): void {
    this.emit("log", {
      text,
      type,
      timestamp: new Date().toLocaleTimeString(),
    });
  }

  private setStatus(next: ConnectionStatus): void {
    if (this.status === next) return;
    this.status = next;
    this.emit("status", next);
  }

  private emitPeers(): void {
    this.emit("peers", [...this.peers]);
  }

  // -------------------- Lifecycle --------------------

  async init(): Promise<void> {
    if (this.initialized) return;
    this.ensureIdentityLoaded();
    this.loadMutedFromStorage();

    try {
      await initDB(this.storageName);

      // Hydrate contacts (with legacy localStorage migration)
      const storedContacts = await getContacts();
      if (storedContacts.length > 0) {
        for (const c of storedContacts) {
          this.trustedPeers.add(c.public_key);
        }
      } else {
        const legacyTrust = safeStorageGet(`${this.keyPrefix}_trust`);
        if (legacyTrust) {
          try {
            const keys: string[] = JSON.parse(legacyTrust);
            for (const pk of keys) {
              if (typeof pk === "string" && pk) {
                this.trustedPeers.add(pk);
                await saveContact({
                  public_key: pk,
                  alias: pk.substring(0, 8),
                  added_at: Date.now(),
                });
              }
            }
          } catch {
            // Ignore malformed legacy trust data
          }
        }
      }

      // Hydrate persisted messages
      const storedMsgs = await getAllMessages();
      for (const m of storedMsgs) {
        const sig = m.signature || m.header?.signature;
        if (!sig) continue;
        const normalized = normalizeMessageRecord(m);
        this.messagesBySig.set(sig, normalized);
        if (normalized.is_pinned === 1 || normalized.is_pinned === true) {
          this.pinnedSignatures.add(sig);
        }
      }

      if (this.maxMessages && this.messagesBySig.size > this.maxMessages) {
        await this.enforceMetabolism(this.maxMessages);
      }

      if (storedMsgs.length > 0) {
        this.emitLog(
          `Cargados ${this.messagesBySig.size} mensajes desde almacenamiento local soberano (IndexedDB).`,
          "success"
        );
      }
      this.initialized = true;
    } catch (err: any) {
      const error = err instanceof Error ? err : new Error(String(err));
      this.emit("error", error);
      this.emitLog(`Error inicializando almacenamiento local: ${error.message}`, "danger");
      this.initialized = true;
    }
  }

  destroy(): void {
    this.disconnect();
    this.listeners.message.clear();
    this.listeners.peers.clear();
    this.listeners.status.clear();
    this.listeners.error.clear();
    this.listeners.log.clear();
  }

  // -------------------- Identity (Pillar 1) --------------------

  private ensureIdentityLoaded(): void {
    if (this.publicKey && this.secretSeedHex) return;

    const storedSec = safeStorageGet(`${this.keyPrefix}_seckey`);
    if (storedSec) {
      try {
        const kp = loadKeyPair(storedSec);
        this.publicKey = toHex(kp.publicKey);
        this.secretSeedHex = toHex(getSeedFromKeyPair(kp));
        safeStorageSet(`${this.keyPrefix}_pubkey`, this.publicKey);
        safeStorageSet(`${this.keyPrefix}_seckey`, this.secretSeedHex);
        return;
      } catch {
        // Fall through and generate fresh identity
      }
    }
    this.regenerateIdentity();
  }

  getPublicKey(): string {
    this.ensureIdentityLoaded();
    return this.publicKey;
  }

  getSecretSeedHex(): string {
    this.ensureIdentityLoaded();
    return this.secretSeedHex;
  }

  exportKey(): PortableKeyData {
    this.ensureIdentityLoaded();
    const kp = loadKeyPair(this.secretSeedHex);
    return exportKeyData(kp);
  }

  importKey(input: string | PortableKeyData): string {
    const parsed: any = typeof input === "string" ? JSON.parse(input) : input;
    const secKey = parsed?.private_key || parsed?.secretKey || parsed?.privateKey;
    if (!secKey || typeof secKey !== "string") {
      throw new Error("Invalid .key format: missing private_key");
    }
    const kp = loadKeyPair(secKey);
    this.publicKey = toHex(kp.publicKey);
    this.secretSeedHex = toHex(getSeedFromKeyPair(kp));
    safeStorageSet(`${this.keyPrefix}_pubkey`, this.publicKey);
    safeStorageSet(`${this.keyPrefix}_seckey`, this.secretSeedHex);
    this.emitLog("Identidad criptográfica importada correctamente.", "success");

    if (this.status === "connected") {
      this.announcePresence();
    }
    return this.publicKey;
  }

  regenerateIdentity(): string {
    const kp = nacl.sign.keyPair();
    this.publicKey = toHex(kp.publicKey);
    this.secretSeedHex = toHex(getSeedFromKeyPair(kp));
    safeStorageSet(`${this.keyPrefix}_pubkey`, this.publicKey);
    safeStorageSet(`${this.keyPrefix}_seckey`, this.secretSeedHex);
    this.emitLog("Nueva identidad Ed25519 generada localmente.", "success");

    if (this.status === "connected") {
      this.announcePresence();
    }
    return this.publicKey;
  }

  // -------------------- Spatial Geohash Subscriptions --------------------

  private normalizeGeohashList(list: string[]): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of list) {
      const clean = (raw || "").trim().replace(/^#/, "").toLowerCase();
      if (clean && !seen.has(clean)) {
        seen.add(clean);
        out.push(clean);
      }
    }
    return out;
  }

  getGeohashes(): string[] {
    return [...this.geohashes];
  }

  setGeohashes(list: string[]): void {
    const normalized = this.normalizeGeohashList(list);
    const prevKey = this.geohashes.join(",");
    const nextKey = normalized.join(",");
    this.geohashes = normalized;

    if (prevKey !== nextKey) {
      if (this.status === "connected") {
        this.announcePresence();
      }
      for (const gh of normalized) {
        this.broadcastInventory(gh);
      }
    }
  }

  // -------------------- Network & Signaling (Pillar 3 & 5) --------------------

  getStatus(): ConnectionStatus {
    return this.status;
  }

  getPeers(): PeerInfo[] {
    return [...this.peers];
  }

  getTrackerUrl(): string {
    return this.trackerUrl;
  }

  connect(): void {
    if (!this.WebSocketCtor) {
      const err = new Error("WebSocket is not available in this environment");
      this.emit("error", err);
      return;
    }

    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore close error
      }
      this.ws = null;
    }

    this.setStatus("connecting");
    this.emitLog(`Conectando al Tracker (${this.trackerUrl})...`, "info");

    const socket = new this.WebSocketCtor(this.trackerUrl);
    this.ws = socket;

    socket.onopen = () => {
      this.setStatus("connected");
      this.emitLog("Conectado al Space-Time Tracker.", "success");
      this.announcePresence();
    };

    socket.onclose = () => {
      if (this.ws === socket) {
        this.ws = null;
      }
      this.setStatus("disconnected");
      this.emitLog("Desconectado del Space-Time Tracker.", "danger");
      this.cleanupAllPeers();
    };

    socket.onerror = () => {
      this.emit("error", new Error("Tracker WebSocket connection error"));
      this.emitLog("Error de conexión con el Tracker.", "danger");
    };

    socket.onmessage = (event: MessageEvent) => {
      void this.handleTrackerMessage(event.data);
    };
  }

  disconnect(): void {
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.cleanupAllPeers();
    this.setStatus("disconnected");
  }

  private announcePresence(): void {
    if (!this.ws || this.ws.readyState !== 1) return;
    if (!this.publicKey || !this.secretSeedHex || this.geohashes.length === 0) return;

    const primaryGeohash = this.geohashes[0];
    try {
      const timestamp = Math.floor(Date.now() / 1000);
      const signature = signTrackerRegistration(
        this.publicKey,
        primaryGeohash,
        timestamp,
        this.secretSeedHex
      );

      const payload: Record<string, any> = {
        type: "register",
        peer_id: this.publicKey,
        geohash: primaryGeohash,
        timestamp,
        signature,
      };
      if (this.geohashes.length > 1) {
        payload.geohashes = this.geohashes;
      }

      this.ws.send(JSON.stringify(payload));
      this.emitLog(
        `Presencia autenticada registrada para ${this.geohashes.map((g) => `#${g}`).join(", ")}`,
        "info"
      );
    } catch (err: any) {
      const error = err instanceof Error ? err : new Error(String(err));
      this.emit("error", error);
      this.emitLog(`Error firmando registro de presencia: ${error.message}`, "danger");
    }
  }

  private async handleTrackerMessage(rawData: string): Promise<void> {
    try {
      const data = JSON.parse(rawData);
      if (!data || typeof data !== "object") return;

      if (data.type === "peer_list" && Array.isArray(data.peers)) {
        this.peers = data.peers.filter((p: any) => p && p.peer_id && p.peer_id !== this.publicKey);
        this.emitPeers();
        this.emitLog(
          `Lista de pares recibida: ${this.peers.length} vecinos activos.`,
          "info"
        );
        for (const peer of this.peers) {
          if (this.publicKey < peer.peer_id) {
            await this.initiatePeerConnection(peer.peer_id);
          }
        }
      } else if (data.type === "peer_joined" && data.peer_id) {
        if (data.peer_id === this.publicKey) return;
        if (!this.peers.some((p) => p.peer_id === data.peer_id)) {
          this.peers = [
            ...this.peers,
            { peer_id: data.peer_id, geohash: data.geohash || "" },
          ];
          this.emitPeers();
        }
        this.emitLog(`Par conectado a la celda: ${data.peer_id.substring(0, 8)}...`, "info");
        if (this.publicKey < data.peer_id) {
          await this.initiatePeerConnection(data.peer_id);
        }
      } else if (data.type === "peer_left" && data.peer_id) {
        this.emitLog(`Par desconectado: ${data.peer_id.substring(0, 8)}...`, "warning");
        this.cleanupPeer(data.peer_id);
      } else if (data.type === "signal" && data.sender && data.signal) {
        await this.handleIncomingSignal(data.sender, data.signal);
      } else if (data.type === "error") {
        const msg = `[Tracker] ${data.code || "error"}: ${data.message || "unknown"}`;
        this.emit("error", new Error(msg));
        this.emitLog(msg, "danger");
      }
    } catch (err: any) {
      this.emit("error", err instanceof Error ? err : new Error(String(err)));
    }
  }

  private cleanupAllPeers(): void {
    for (const peerId of Array.from(this.pcs.keys())) {
      this.cleanupPeer(peerId);
    }
    this.pcs.clear();
    this.dataChannels.clear();
    this.pendingCandidates.clear();
    if (this.peers.length > 0) {
      this.peers = [];
      this.emitPeers();
    }
  }

  private cleanupPeer(targetPeerId: string): void {
    const pc = this.pcs.get(targetPeerId);
    if (pc) {
      this.pcs.delete(targetPeerId);
      try {
        pc.close();
      } catch {
        // ignore
      }
    }
    const dc = this.dataChannels.get(targetPeerId);
    if (dc) {
      this.dataChannels.delete(targetPeerId);
      try {
        dc.close();
      } catch {
        // ignore
      }
    }
    this.pendingCandidates.delete(targetPeerId);
    const prevLen = this.peers.length;
    this.peers = this.peers.filter((p) => p.peer_id !== targetPeerId);
    if (this.peers.length !== prevLen) {
      this.emitPeers();
    }
  }

  private async initiatePeerConnection(targetPeerId: string): Promise<void> {
    if (!this.RTCPeerConnectionCtor) return;
    if (this.pcs.has(targetPeerId)) return;

    this.emitLog(`[P2P] Iniciando conexión con ${targetPeerId.substring(0, 8)}...`, "info");
    const pc = new this.RTCPeerConnectionCtor({ iceServers: this.iceServers });
    this.pcs.set(targetPeerId, pc);

    pc.onconnectionstatechange = () => {
      const state = pc.connectionState;
      if (state === "disconnected" || state === "failed" || state === "closed") {
        this.cleanupPeer(targetPeerId);
      }
    };

    pc.oniceconnectionstatechange = () => {
      const state = pc.iceConnectionState;
      if (state === "disconnected" || state === "failed" || state === "closed") {
        this.cleanupPeer(targetPeerId);
      }
    };

    pc.onicecandidate = (event) => {
      if (event.candidate && this.ws && this.ws.readyState === 1) {
        this.ws.send(
          JSON.stringify({
            type: "signal",
            target: targetPeerId,
            signal: { candidate: event.candidate },
          })
        );
      }
    };

    const dc = pc.createDataChannel("handshake-sync");
    this.setupDataChannel(targetPeerId, dc);
    this.dataChannels.set(targetPeerId, dc);

    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      if (this.ws && this.ws.readyState === 1) {
        this.ws.send(
          JSON.stringify({
            type: "signal",
            target: targetPeerId,
            signal: { sdp: offer },
          })
        );
      }
    } catch (err) {
      this.cleanupPeer(targetPeerId);
      this.emit("error", err instanceof Error ? err : new Error(String(err)));
    }
  }

  private async handleIncomingSignal(sender: string, signal: any): Promise<void> {
    if (!this.RTCPeerConnectionCtor) return;

    let pc = this.pcs.get(sender);
    if (pc && signal.sdp && signal.sdp.type === "offer") {
      this.cleanupPeer(sender);
      pc = undefined;
    }

    if (!pc) {
      const newPc = new this.RTCPeerConnectionCtor({ iceServers: this.iceServers });
      pc = newPc;
      this.pcs.set(sender, newPc);

      newPc.onconnectionstatechange = () => {
        const state = newPc.connectionState;
        if (state === "disconnected" || state === "failed" || state === "closed") {
          this.cleanupPeer(sender);
        }
      };

      newPc.oniceconnectionstatechange = () => {
        const state = newPc.iceConnectionState;
        if (state === "disconnected" || state === "failed" || state === "closed") {
          this.cleanupPeer(sender);
        }
      };

      newPc.onicecandidate = (event) => {
        if (event.candidate && this.ws && this.ws.readyState === 1) {
          this.ws.send(
            JSON.stringify({
              type: "signal",
              target: sender,
              signal: { candidate: event.candidate },
            })
          );
        }
      };

      newPc.ondatachannel = (event) => {
        this.setupDataChannel(sender, event.channel);
        this.dataChannels.set(sender, event.channel);
      };
    }

    try {
      if (signal.sdp) {
        const desc =
          typeof RTCSessionDescription !== "undefined"
            ? new RTCSessionDescription(signal.sdp)
            : signal.sdp;
        await pc.setRemoteDescription(desc);

        if (signal.sdp.type === "offer") {
          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          if (this.ws && this.ws.readyState === 1) {
            this.ws.send(
              JSON.stringify({
                type: "signal",
                target: sender,
                signal: { sdp: answer },
              })
            );
          }
        }

        const queue = this.pendingCandidates.get(sender) || [];
        for (const candidate of queue) {
          try {
            const ice =
              typeof RTCIceCandidate !== "undefined"
                ? new RTCIceCandidate(candidate)
                : (candidate as any);
            await pc.addIceCandidate(ice);
          } catch {
            // ignore stale candidate
          }
        }
        this.pendingCandidates.delete(sender);
      } else if (signal.candidate) {
        if (pc.remoteDescription && pc.remoteDescription.type) {
          const ice =
            typeof RTCIceCandidate !== "undefined"
              ? new RTCIceCandidate(signal.candidate)
              : signal.candidate;
          await pc.addIceCandidate(ice);
        } else {
          const queue = this.pendingCandidates.get(sender) || [];
          queue.push(signal.candidate);
          this.pendingCandidates.set(sender, queue);
        }
      }
    } catch (err) {
      this.pendingCandidates.delete(sender);
      this.emit("error", err instanceof Error ? err : new Error(String(err)));
    }
  }

  private sendInventory(dc: RTCDataChannel, targetGeohash: string): void {
    if (!targetGeohash || dc.readyState !== "open") return;
    const allMsgs = Array.from(this.messagesBySig.values());
    const prefixLen = Math.min(5, targetGeohash.length);
    const signatures = filterSignaturesByGeohash(allMsgs, targetGeohash, prefixLen);
    const msg: InventoryMessage = {
      type: "inventory",
      geohash: targetGeohash,
      signatures,
    };
    try {
      dc.send(JSON.stringify(msg));
      this.emitLog(`[P2P] Inventario enviado (${signatures.length} firmas) para #${targetGeohash}.`, "info");
    } catch {
      // ignore send error on closing channel
    }
  }

  private broadcastInventory(targetGeohash: string): void {
    if (!targetGeohash) return;
    for (const dc of this.dataChannels.values()) {
      if (dc.readyState === "open") {
        this.sendInventory(dc, targetGeohash);
      }
    }
  }

  /**
   * Wires up a `handshake-sync` RTCDataChannel with the 3-step inventory negotiation protocol.
   * Publicly callable in tests to exercise DataChannel sync deterministically.
   */
  setupDataChannel(peerId: string, dc: RTCDataChannel): void {
    const onOpenHandler = () => {
      this.emitLog(`[P2P] Canal handshake-sync activo con ${peerId.substring(0, 8)}`, "success");
      for (const gh of this.geohashes) {
        this.sendInventory(dc, gh);
      }
    };

    if (dc.readyState === "open") {
      onOpenHandler();
    } else {
      dc.onopen = onOpenHandler;
    }

    dc.onclose = () => {
      this.cleanupPeer(peerId);
    };

    dc.onmessage = (event: MessageEvent) => {
      void this.handleDataChannelMessage(peerId, dc, event.data);
    };
  }

  private async handleDataChannelMessage(
    peerId: string,
    dc: RTCDataChannel,
    rawData: string
  ): Promise<void> {
    let data: any;
    try {
      data = JSON.parse(rawData);
    } catch {
      return;
    }
    if (!data || typeof data !== "object") return;

    if (data.type === "inventory") {
      if (typeof data.geohash !== "string" || !data.geohash || !Array.isArray(data.signatures)) {
        return;
      }
      const existing = new Set<string>(this.messagesBySig.keys());
      const missing = diffInventory(data.signatures, existing);
      if (missing.length > 0) {
        dc.send(
          JSON.stringify({
            type: "request_missing",
            signatures: missing,
          })
        );
        this.emitLog(
          `[P2P] Solicitados ${missing.length} mensajes faltantes a ${peerId.substring(0, 8)}.`,
          "info"
        );
      }
    } else if (data.type === "request_missing") {
      if (!Array.isArray(data.signatures)) return;
      const allAvailable = Array.from(this.messagesBySig.values());
      const requested = findGraffitisBySignatures(allAvailable, data.signatures).map(toWireMessage);
      dc.send(
        JSON.stringify({
          type: "sync_response",
          messages: requested,
        })
      );
      this.emitLog(
        `[P2P] Enviados ${requested.length} mensajes solicitados a ${peerId.substring(0, 8)}.`,
        "info"
      );
    } else if (data.type === "request_sync") {
      if (typeof data.geohash !== "string" || !data.geohash) return;
      const targetPrefix = data.geohash.substring(0, 5);
      const filtered = Array.from(this.messagesBySig.values())
        .filter((m) => getMessageGeohash(m).startsWith(targetPrefix))
        .map(toWireMessage);
      dc.send(
        JSON.stringify({
          type: "sync_response",
          messages: filtered,
        })
      );
    } else if (data.type === "sync_response") {
      const incoming = data.messages || data.graffitis;
      if (!Array.isArray(incoming)) return;

      const existing = new Set<string>(this.messagesBySig.keys());
      const verified = processIncomingGraffitis(incoming, existing);
      if (verified.length === 0) return;

      const normalizedBatch: HandshakeMessage[] = [];
      for (const rawMsg of verified) {
        const record = normalizeMessageRecord({ ...rawMsg, is_local: false });
        this.messagesBySig.set(record.signature, record);
        normalizedBatch.push(record);
      }

      try {
        await dbSaveMessages(normalizedBatch);
      } catch (err) {
        this.emit("error", err instanceof Error ? err : new Error(String(err)));
      }

      if (this.maxMessages && this.messagesBySig.size > this.maxMessages) {
        await this.enforceMetabolism(this.maxMessages);
      }

      for (const record of normalizedBatch) {
        if (this.messagesBySig.has(record.signature)) {
          this.emit("message", record, "remote");
        }
      }
      this.emitLog(`[P2P] Sincronizados ${normalizedBatch.length} nuevos mensajes.`, "success");
    }
  }

  // -------------------- Messages & Queries (Pillar 2 & 4) --------------------

  async publish(input: PublishInput): Promise<HandshakeMessage> {
    this.ensureIdentityLoaded();
    const text = input.text.trim();
    if (!text) {
      throw new Error("Message text cannot be empty");
    }

    const geohash = input.geohash
      ? input.geohash.trim().replace(/^#/, "").toLowerCase()
      : encodeGeohash(input.lat, input.lon, 7);
    const timestamp =
      typeof input.timestamp === "number"
        ? Math.floor(input.timestamp)
        : Math.floor(Date.now() / 1000);

    const content: Record<string, any> = { text };
    if (input.attachments && input.attachments.length > 0) {
      content.attachments = input.attachments;
    }

    const messageToSign: Record<string, any> = {
      version: "1.0",
      header: {
        type: "PUBLIC",
        owner_pk: null,
        author_pk: this.publicKey,
        parent_signature: input.parentSignature ?? null,
      },
      anchor: {
        timestamp,
        geohash,
        coordinates: {
          lat: Number(input.lat.toFixed(6)),
          lon: Number(input.lon.toFixed(6)),
        },
        proof: {
          type: input.proofType || "GPS",
          data:
            input.proofData !== undefined
              ? input.proofData
              : `${input.lat.toFixed(6)},${input.lon.toFixed(6)}`,
        },
      },
      content,
    };

    const signingString = canonicalStringify(messageToSign);
    const signingBytes = utf8ToBytes(signingString);
    if (signingBytes.length > MAX_MESSAGE_SIZE_BYTES) {
      throw new Error(
        `Message exceeds maximum allowed size of ${MAX_MESSAGE_SIZE_BYTES} bytes`
      );
    }

    const kp = loadKeyPair(this.secretSeedHex);
    const sigBytes = nacl.sign.detached(signingBytes, kp.secretKey);
    const signatureHex = toHex(sigBytes);

    const signed = {
      ...messageToSign,
      header: {
        ...messageToSign.header,
        signature: signatureHex,
      },
    };

    if (!verifyMessage(signed)) {
      throw new Error("Self-verification failed on published message");
    }

    const record = normalizeMessageRecord({ ...signed, is_local: true });
    this.messagesBySig.set(record.signature, record);
    await dbSaveMessage(record);

    if (this.maxMessages && this.messagesBySig.size > this.maxMessages) {
      await this.enforceMetabolism(this.maxMessages);
    }

    this.emit("message", record, "local");
    this.broadcastInventory(geohash);
    return record;
  }

  /**
   * Verifies (zero-trust) and ingests an external message into local sovereign storage.
   */
  async ingestExternalMessage(
    rawMsg: any,
    options: { isLocal?: boolean; skipVerification?: boolean } = {}
  ): Promise<HandshakeMessage | null> {
    if (!rawMsg || typeof rawMsg !== "object") return null;
    if (!options.skipVerification && !verifyMessage(rawMsg)) {
      return null;
    }

    const record = normalizeMessageRecord({
      ...rawMsg,
      is_local: options.isLocal ?? true,
    });
    const isNew = !this.messagesBySig.has(record.signature);
    this.messagesBySig.set(record.signature, record);
    await dbSaveMessage(record);

    if (this.maxMessages && this.messagesBySig.size > this.maxMessages) {
      await this.enforceMetabolism(this.maxMessages);
    }

    if (isNew) {
      this.emit("message", record, options.isLocal ? "local" : "remote");
    }
    return record;
  }

  getMessages(): HandshakeMessage[] {
    return Array.from(this.messagesBySig.values());
  }

  async query(filter: QueryFilter = {}): Promise<HandshakeMessage[]> {
    if (!this.initialized) {
      await this.init();
    }

    const prefix = filter.geohashPrefix
      ? filter.geohashPrefix.trim().replace(/^#/, "").toLowerCase()
      : "";
    const q = filter.search ? filter.search.trim().toLowerCase() : "";

    return Array.from(this.messagesBySig.values())
      .filter((m) => {
        const author = m.author_pk || m.header?.author_pk || "";
        if (!filter.includeMuted && this.mutedPeers.has(author)) {
          return false;
        }
        if (prefix && !getMessageGeohash(m).toLowerCase().startsWith(prefix)) {
          return false;
        }
        const ts = getMessageTimestamp(m);
        if (typeof filter.from === "number" && ts < filter.from) {
          return false;
        }
        if (typeof filter.to === "number" && ts > filter.to) {
          return false;
        }
        if (q) {
          const text = (m.content?.text || "").toLowerCase();
          const gh = getMessageGeohash(m).toLowerCase();
          if (!text.includes(q) && !gh.includes(q) && !author.toLowerCase().includes(q)) {
            return false;
          }
        }
        return true;
      })
      .sort((a, b) => getMessageTimestamp(a) - getMessageTimestamp(b));
  }

  buildThreads(messages?: HandshakeMessage[]): ThreadNode[] {
    const list = messages ?? this.getMessages();
    const map = new Map<string, ThreadNode>();

    for (const m of list) {
      const sig = m.signature || m.header?.signature;
      if (sig) {
        map.set(sig, { ...m, replies: [] });
      }
    }

    const roots: ThreadNode[] = [];
    for (const m of list) {
      const sig = m.signature || m.header?.signature;
      if (!sig) continue;
      const node = map.get(sig)!;
      const parentSig = m.parent_signature ?? m.header?.parent_signature ?? null;
      if (parentSig && map.has(parentSig)) {
        map.get(parentSig)!.replies.push(node);
      } else {
        roots.push(node);
      }
    }

    const sortRecursive = (nodes: ThreadNode[]) => {
      nodes.sort((a, b) => getMessageTimestamp(a) - getMessageTimestamp(b));
      for (const n of nodes) {
        sortRecursive(n.replies);
      }
    };
    sortRecursive(roots);
    return roots;
  }

  async getThread(rootSignature: string): Promise<ThreadNode | null> {
    if (!this.initialized) {
      await this.init();
    }
    const map = new Map<string, ThreadNode>();
    for (const m of this.messagesBySig.values()) {
      map.set(m.signature, { ...m, replies: [] });
    }
    for (const node of map.values()) {
      const parentSig = node.parent_signature ?? node.header?.parent_signature ?? null;
      if (parentSig && map.has(parentSig)) {
        map.get(parentSig)!.replies.push(node);
      }
    }
    const root = map.get(rootSignature);
    if (!root) return null;

    const sortRecursive = (node: ThreadNode) => {
      node.replies.sort((a, b) => getMessageTimestamp(a) - getMessageTimestamp(b));
      for (const child of node.replies) {
        sortRecursive(child);
      }
    };
    sortRecursive(root);
    return root;
  }

  // -------------------- Sovereign Controls & Metabolism (Pillar 4) --------------------

  async pin(signature: string): Promise<void> {
    await this.setPinState(signature, true);
  }

  async unpin(signature: string): Promise<void> {
    await this.setPinState(signature, false);
  }

  private async setPinState(signature: string, pinned: boolean): Promise<void> {
    const existing = this.messagesBySig.get(signature);
    if (existing) {
      existing.is_pinned = pinned ? 1 : 0;
      this.messagesBySig.set(signature, { ...existing });
    }
    if (pinned) {
      this.pinnedSignatures.add(signature);
    } else {
      this.pinnedSignatures.delete(signature);
    }
    await dbTogglePin(signature, pinned);
  }

  getPinnedSignatures(): Set<string> {
    return new Set(this.pinnedSignatures);
  }

  async trustPeer(publicKey: string, alias?: string): Promise<void> {
    if (!publicKey) return;
    this.trustedPeers.add(publicKey);
    await saveContact({
      public_key: publicKey,
      alias: alias || publicKey.substring(0, 8),
      added_at: Date.now(),
    });
    safeStorageSet(`${this.keyPrefix}_trust`, JSON.stringify(Array.from(this.trustedPeers)));
  }

  async untrustPeer(publicKey: string): Promise<void> {
    if (!publicKey) return;
    this.trustedPeers.delete(publicKey);
    await deleteContact(publicKey);
    safeStorageSet(`${this.keyPrefix}_trust`, JSON.stringify(Array.from(this.trustedPeers)));
  }

  getTrustedPeers(): string[] {
    return Array.from(this.trustedPeers);
  }

  private loadMutedFromStorage(): void {
    const raw = safeStorageGet(`${this.keyPrefix}_muted`);
    if (!raw) return;
    try {
      const list = JSON.parse(raw);
      if (Array.isArray(list)) {
        for (const pk of list) {
          if (typeof pk === "string" && pk) {
            this.mutedPeers.add(pk);
          }
        }
      }
    } catch {
      // ignore malformed muted list
    }
  }

  mutePeer(publicKey: string): void {
    if (!publicKey) return;
    this.mutedPeers.add(publicKey);
    safeStorageSet(`${this.keyPrefix}_muted`, JSON.stringify(Array.from(this.mutedPeers)));
  }

  unmutePeer(publicKey: string): void {
    if (!publicKey) return;
    this.mutedPeers.delete(publicKey);
    safeStorageSet(`${this.keyPrefix}_muted`, JSON.stringify(Array.from(this.mutedPeers)));
  }

  getMutedPeers(): string[] {
    return Array.from(this.mutedPeers);
  }

  /**
   * Local FIFO storage metabolism (Pillar 4):
   * Evicts the oldest non-immune messages when local storage exceeds `limit`.
   * Immunity rules:
   * - Pinned messages (`is_pinned`) are NEVER evicted.
   * - Messages authored by a trusted contact (`trustedPeers`) are NEVER evicted.
   * - Messages authored by the local node's own public key are NEVER evicted.
   */
  async enforceMetabolism(limit: number = this.maxMessages ?? 5000): Promise<number> {
    if (limit <= 0 || this.messagesBySig.size <= limit) return 0;

    const excess = this.messagesBySig.size - limit;
    const evictable = Array.from(this.messagesBySig.values())
      .filter((m) => {
        const sig = m.signature;
        const author = m.author_pk || m.header?.author_pk || "";
        const isPinned = this.pinnedSignatures.has(sig) || m.is_pinned === 1 || m.is_pinned === true;
        const isTrusted = this.trustedPeers.has(author);
        const isOwn = Boolean(this.publicKey && author === this.publicKey);
        return !isPinned && !isTrusted && !isOwn;
      })
      .sort((a, b) => getMessageTimestamp(a) - getMessageTimestamp(b));

    const toEvict = evictable.slice(0, excess).map((m) => m.signature);
    if (toEvict.length === 0) return 0;

    for (const sig of toEvict) {
      this.messagesBySig.delete(sig);
    }
    await deleteMessages(toEvict);
    return toEvict.length;
  }
}

/**
 * Factory function creating a new headless HandshakeClient instance.
 */
export function createHandshakeClient(
  config: HandshakeClientConfig = {}
): HandshakeClient {
  return new HandshakeClient(config);
}
