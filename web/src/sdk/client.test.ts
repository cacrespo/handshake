import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  createHandshakeClient,
  resolveDefaultTrackerUrl,
  toWireMessage,
  verifyTrackerRegistration,
  verifyMessage,
  loadKeyPair,
  canonicalStringify,
  utf8ToBytes,
  toHex,
} from "./index";
import nacl from "tweetnacl";
import { initDB, clearAll, closeDB } from "../storage/db";

const TEST_SEED_A = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const EXPECTED_PK_A = "207a067892821e25d770f1fba0c47c11ff4b813e54162ece9eb839e076231ab6";
const TEST_SEED_B = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";

class MockWebSocket {
  static instances: MockWebSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  url: string;
  onopen: ((ev: any) => void) | null = null;
  onclose: ((ev: any) => void) | null = null;
  onerror: ((ev: any) => void) | null = null;
  onmessage: ((ev: any) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  open() {
    this.readyState = 1;
    this.onopen?.({});
  }

  send(data: string) {
    this.sent.push(data);
  }

  receive(payload: unknown) {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  close() {
    this.readyState = 3;
    this.onclose?.({});
  }
}

function createMockChannelPair() {
  const chA: any = {
    label: "handshake-sync",
    readyState: "open",
    onopen: null,
    onclose: null,
    onmessage: null,
    sent: [] as string[],
    send(data: string) {
      chA.sent.push(data);
      queueMicrotask(() => chB.onmessage?.({ data }));
    },
    close() {
      chA.readyState = "closed";
      chA.onclose?.({});
    },
  };
  const chB: any = {
    label: "handshake-sync",
    readyState: "open",
    onopen: null,
    onclose: null,
    onmessage: null,
    sent: [] as string[],
    send(data: string) {
      chB.sent.push(data);
      queueMicrotask(() => chA.onmessage?.({ data }));
    },
    close() {
      chB.readyState = "closed";
      chB.onclose?.({});
    },
  };
  return [chA as RTCDataChannel, chB as RTCDataChannel] as const;
}

describe("@handshake/client Headless SDK", () => {
  beforeEach(async () => {
    localStorage.clear();
    MockWebSocket.instances = [];
    closeDB();
    await initDB("handshake_sdk_test_db");
    await clearAll();
  });

  it("resolves tracker URL dynamically based on explicit config or default", () => {
    expect(resolveDefaultTrackerUrl("wss://handshake.cacrespo.xyz/ws/tracker/")).toBe(
      "wss://handshake.cacrespo.xyz/ws/tracker/"
    );
    expect(resolveDefaultTrackerUrl()).toBe("ws://localhost:8000/ws/tracker/");
  });

  it("manages portable Ed25519 identity export, import, and regeneration", async () => {
    const client = createHandshakeClient({ storageName: "handshake_sdk_test_db" });
    await client.init();

    const importedPk = client.importKey({
      public_key: EXPECTED_PK_A,
      private_key: TEST_SEED_A,
    });
    expect(importedPk).toBe(EXPECTED_PK_A);
    expect(client.getPublicKey()).toBe(EXPECTED_PK_A);

    const exported = client.exportKey();
    expect(exported.public_key).toBe(EXPECTED_PK_A);
    expect(exported.private_key).toBe(TEST_SEED_A);

    const newPk = client.regenerateIdentity();
    expect(newPk).not.toBe(EXPECTED_PK_A);
    expect(newPk).toHaveLength(64);
    client.destroy();
  });

  it("signs Ed25519 tracker REGISTER challenge with multi-cell geohashes", async () => {
    const client = createHandshakeClient({
      trackerUrl: "wss://tracker.example/ws/tracker/",
      geohashes: ["69y6z", "69y7b"],
      storageName: "handshake_sdk_test_db",
      WebSocketImpl: MockWebSocket as any,
    });
    await client.init();
    client.importKey({ public_key: EXPECTED_PK_A, private_key: TEST_SEED_A });

    const statuses: string[] = [];
    client.on("status", (s) => statuses.push(s));

    client.connect();
    expect(MockWebSocket.instances).toHaveLength(1);
    const ws = MockWebSocket.instances[0];
    expect(ws.url).toBe("wss://tracker.example/ws/tracker/");

    ws.open();
    expect(statuses).toEqual(["connecting", "connected"]);
    expect(ws.sent).toHaveLength(1);

    const reg = JSON.parse(ws.sent[0]);
    expect(reg.type).toBe("register");
    expect(reg.peer_id).toBe(EXPECTED_PK_A);
    expect(reg.geohash).toBe("69y6z");
    expect(reg.geohashes).toEqual(["69y6z", "69y7b"]);
    expect(
      verifyTrackerRegistration(reg.peer_id, reg.geohash, reg.timestamp, reg.signature)
    ).toBe(true);

    client.disconnect();
    expect(client.getStatus()).toBe("disconnected");
  });

  it("publishes signed v1.0 messages, builds threads, and rejects forged or >64KB payloads", async () => {
    const client = createHandshakeClient({ storageName: "handshake_sdk_test_db" });
    await client.init();
    client.importKey({ public_key: EXPECTED_PK_A, private_key: TEST_SEED_A });

    const root = await client.publish({
      lat: -34.588,
      lon: -58.638,
      geohash: "69y6z12",
      text: "Panadería abierta en Hurlingham",
      timestamp: 1730000000,
    });
    expect(verifyMessage(toWireMessage(root))).toBe(true);
    expect(root.anchor?.geohash).toBe("69y6z12");

    const reply = await client.publish({
      lat: -34.588,
      lon: -58.638,
      geohash: "69y6z12",
      text: "¡Excelentes medialunas!",
      parentSignature: root.signature,
      timestamp: 1730000060,
    });

    const thread = await client.getThread(root.signature);
    expect(thread).not.toBeNull();
    expect(thread!.replies).toHaveLength(1);
    expect(thread!.replies[0].signature).toBe(reply.signature);

    // Reject payload > 64 KB
    await expect(
      client.publish({
        lat: -34.588,
        lon: -58.638,
        text: "X".repeat(65 * 1024),
      })
    ).rejects.toThrow(/maximum allowed size/i);

    // Zero-trust ingestion rejects tampered message
    const tampered = {
      ...root,
      content: { text: "Tampered text" },
    };
    const accepted = await client.ingestExternalMessage(tampered);
    expect(accepted).toBeNull();

    client.destroy();
  });

  it("completes 3-step handshake-sync inventory negotiation across two paired peers", async () => {
    const peerA = createHandshakeClient({
      storageName: "handshake_sdk_peer_a",
      identityStorageKeyPrefix: "peer_a",
      geohashes: ["69y6z"],
    });
    const peerB = createHandshakeClient({
      storageName: "handshake_sdk_peer_b",
      identityStorageKeyPrefix: "peer_b",
      geohashes: ["69y6z"],
    });

    await initDB("handshake_sdk_peer_a");
    await clearAll();
    await peerA.init();
    peerA.importKey({ public_key: EXPECTED_PK_A, private_key: TEST_SEED_A });

    const kpB = loadKeyPair(TEST_SEED_B);
    const pkB = toHex(kpB.publicKey);
    await initDB("handshake_sdk_peer_b");
    await clearAll();
    await peerB.init();
    peerB.importKey({ public_key: pkB, private_key: TEST_SEED_B });

    const msgA = await peerA.publish({
      lat: -34.588,
      lon: -58.638,
      geohash: "69y6z5a",
      text: "Aviso vecinal desde Peer A",
      timestamp: 1730001000,
    });

    const receivedOnB = vi.fn();
    peerB.on("message", receivedOnB);

    const [chA, chB] = createMockChannelPair();
    peerB.setupDataChannel(EXPECTED_PK_A, chB);
    peerA.setupDataChannel(pkB, chA);

    // Let microtask queue settle for 3-step negotiation (inventory -> request_missing -> sync_response)
    await new Promise((r) => setTimeout(r, 30));

    expect(receivedOnB).toHaveBeenCalledTimes(1);
    const synced = await peerB.query({ geohashPrefix: "69y6z" });
    expect(synced.some((m) => m.signature === msgA.signature)).toBe(true);

    peerA.destroy();
    peerB.destroy();
  });

  it("enforces FIFO metabolism while granting immunity to pinned, trusted, and own messages", async () => {
    const client = createHandshakeClient({
      storageName: "handshake_sdk_test_db",
      maxMessages: 2,
    });
    await client.init();
    client.importKey({ public_key: EXPECTED_PK_A, private_key: TEST_SEED_A });

    const makeSignedFromSeed = (seedHex: string, text: string, timestamp: number) => {
      const kp = loadKeyPair(seedHex);
      const base = {
        version: "1.0",
        header: {
          type: "PUBLIC",
          owner_pk: null,
          author_pk: toHex(kp.publicKey),
          parent_signature: null,
        },
        anchor: {
          timestamp,
          geohash: "69y6z11",
          proof: { type: "NONE", data: null },
        },
        content: { text },
      };
      const sig = toHex(nacl.sign.detached(utf8ToBytes(canonicalStringify(base)), kp.secretKey));
      return { ...base, header: { ...base.header, signature: sig } };
    };

    const trustedSeed = TEST_SEED_B;
    const trustedPk = toHex(loadKeyPair(trustedSeed).publicKey);
    await client.trustPeer(trustedPk, "Vecino Confiable");

    const strangerSeed = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const strangerOld = makeSignedFromSeed(strangerSeed, "Old disposable", 1700000001);
    const strangerPinned = makeSignedFromSeed(strangerSeed, "Pinned important", 1700000002);
    const trustedOld = makeSignedFromSeed(trustedSeed, "Trusted author old", 1700000000);

    // Ingest with high temporary limit first, then pin & enforce limit=2
    const cNoCap = createHandshakeClient({ storageName: "handshake_sdk_test_db" });
    await cNoCap.init();
    await cNoCap.ingestExternalMessage(trustedOld, { isLocal: false });
    await cNoCap.ingestExternalMessage(strangerOld, { isLocal: false });
    await cNoCap.ingestExternalMessage(strangerPinned, { isLocal: false });
    await cNoCap.trustPeer(trustedPk, "Vecino Confiable");
    await cNoCap.pin(strangerPinned.header.signature);

    const evicted = await cNoCap.enforceMetabolism(2);
    expect(evicted).toBe(1);

    const remaining = await cNoCap.query();
    const remainingSigs = remaining.map((m) => m.signature);
    // Oldest disposable stranger message MUST be evicted
    expect(remainingSigs).not.toContain(strangerOld.header.signature);
    // Trusted author AND pinned message MUST survive (Pillar 4 immunity)
    expect(remainingSigs).toContain(trustedOld.header.signature);
    expect(remainingSigs).toContain(strangerPinned.header.signature);

    // Muting hides author from default query()
    cNoCap.mutePeer(trustedPk);
    const afterMute = await cNoCap.query();
    expect(afterMute.some((m) => m.signature === trustedOld.header.signature)).toBe(false);
    const withMuted = await cNoCap.query({ includeMuted: true });
    expect(withMuted.some((m) => m.signature === trustedOld.header.signature)).toBe(true);

    client.destroy();
    cNoCap.destroy();
  });
});
