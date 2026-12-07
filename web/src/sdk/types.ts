import type { HandshakeMessage, ContactRecord } from "../storage/db";

export type { HandshakeMessage, ContactRecord };

export type ConnectionStatus = "disconnected" | "connecting" | "connected";

export interface PeerInfo {
  peer_id: string;
  geohash: string;
  geohashes?: string[];
}

export interface PortableKeyData {
  public_key: string;
  private_key: string;
}

export interface LogEntry {
  text: string;
  type: "info" | "success" | "warning" | "danger";
  timestamp: string;
}

export interface PublishInput {
  lat: number;
  lon: number;
  text: string;
  geohash?: string;
  parentSignature?: string | null;
  timestamp?: number;
  proofType?: string;
  proofData?: string | null;
  attachments?: Array<{ url: string; sha256: string; mime_type: string }>;
}

export interface QueryFilter {
  geohashPrefix?: string;
  from?: number;
  to?: number;
  includeMuted?: boolean;
  search?: string;
}

export interface ThreadNode extends HandshakeMessage {
  replies: ThreadNode[];
}

export type MessageSource = "local" | "remote" | "hydrated";

export interface ClientEventMap {
  message: (msg: HandshakeMessage, source: MessageSource) => void;
  peers: (peers: PeerInfo[]) => void;
  status: (status: ConnectionStatus) => void;
  error: (error: Error) => void;
  log: (entry: LogEntry) => void;
}

export interface HandshakeClientConfig {
  /** WebSocket signaling tracker URL. Auto-detected if omitted. */
  trackerUrl?: string;
  /** Initial spatial Geohash cells to subscribe/sync. */
  geohashes?: string[];
  /** IndexedDB database name (default: "handshake_db"). */
  storageName?: string;
  /** Prefix for localStorage identity/mute keys (default: "handshake"). */
  identityStorageKeyPrefix?: string;
  /** Optional custom ICE servers for WebRTC peer connections. */
  iceServers?: RTCIceServer[];
  /** Optional local metabolism storage limit (FIFO eviction with immunity for pinned/trusted). */
  maxMessages?: number;
  /** Optional WebSocket constructor override (for testing or non-browser runtimes). */
  WebSocketImpl?: typeof WebSocket;
  /** Optional RTCPeerConnection constructor override (for testing). */
  RTCPeerConnectionImpl?: typeof RTCPeerConnection;
}
