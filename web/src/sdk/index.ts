/**
 * @handshake/client — Headless TypeScript/ESM SDK for the Handshake P2P Space-Time Protocol.
 *
 * Framework-agnostic (zero React, zero Leaflet dependencies).
 * Suitable for vanilla JS portals (e.g., hurlingham.xyz), React/Vue/Svelte apps, or custom web clients.
 */

export {
  HandshakeClient,
  createHandshakeClient,
  resolveDefaultTrackerUrl,
  toWireMessage,
} from "./client";

export type {
  HandshakeClientConfig,
  ConnectionStatus,
  PeerInfo,
  PortableKeyData,
  LogEntry,
  PublishInput,
  QueryFilter,
  ThreadNode,
  MessageSource,
  ClientEventMap,
  HandshakeMessage,
  ContactRecord,
} from "./types";

export {
  encodeGeohash,
  decodeGeohash,
  canonicalStringify,
  verifyMessage,
  signMessage,
  loadKeyPair,
  getSeedFromKeyPair,
  exportKeyData,
  signTrackerRegistration,
  verifyTrackerRegistration,
  toHex,
  fromHex,
  utf8ToBytes,
  getMessageTimestamp,
  getMessageGeohash,
  getMessageCoordinates,
  MAX_MESSAGE_SIZE_BYTES,
} from "../utils";

export {
  filterSignaturesByGeohash,
  diffInventory,
  findGraffitisBySignatures,
  processIncomingGraffitis,
} from "../sync";
