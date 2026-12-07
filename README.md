# Handshake: Space-Time Connections

## The Vision
**Handshake** is a decentralized, space-time anchored communication network where the central focus is **the message, not user profiles or accounts**. 

Rather than managing abstract digital identities or infinite algorithm-driven feeds, Handshake proposes a landscape of **sovereign messages anchored in exact coordinates and time**. Location is never passive surveillance or tracking imposed on the user; it is an **expressive, voluntary, and strictly necessary act**—in Handshake, no message can exist without its space-time anchor. The virtual network's core unit of value and memory is the message itself—seeded, preserved, and explored collectively through peer-to-peer swarms. While physical proximity or in-person exchanges exist as optional local capabilities, messages live, circulate, and retain value on their own merit across space and time.

## Architectural Pillars
Handshake is founded on five inviolable architectural invariants (detailed in [Architectural Invariants](docs/architecture-invariants.md)):

1. **Cryptographic Identity:** Sovereign asymmetric keypairs without centralized user accounts; deterministic canonical serialization (RFC 8785) ensures tamper-proof message authenticity.
2. **Space-Time Anchoring:** Messages exist strictly at voluntary, expressive coordinates (latitude, longitude, derived geohash cell, and timestamp) for both root messages and conversation replies.
3. **Decentralized Network Topology:** Distribution is strictly peer-to-peer; the Space-Time Tracker serves as an ephemeral matchmaking coordinator with no centralized persistence of messages or accounts.
4. **Sovereign Storage & Emergent Persistence:** Local-first storage where clients maintain message custody and execute queries independently; message longevity is an emergent property sustained by sovereign nodes.
5. **Direct P2P Synchronization:** Messages disseminate directly between peers via demand-driven, inventory-first gossip with zero trust on the underlying transport.

## Space-Time Swarms & Collective Custody
The network is organized around peer-to-peer swarms, sovereign local storage, and collective custody:

1. **Local by Default:** Every message is anchored in its exact space-time coordinates, discovered when exploring those coordinates.
2. **Collective Custody (Seed / Unseed):** Users act as custodians of spatial memory. You sovereignly choose which messages to seed and preserve in your local storage, and which to leave to automatic storage cleanup.
3. **P2P Handshakes:** When nodes explore the same space-time zone, they establish direct peer-to-peer connections (WebRTC data handshakes) to discover and synchronize messages without servers.
4. **Trusted Contacts & Storage Immunity:** Users can optionally exchange cryptographic identities (via QR or BLE handshakes) to build local contact books, granting their messages visual prominence and immunity from storage purges.

## Architecture: The Web MVP

We are building a Web-first MVP that leverages browser technologies for a decentralized experience.

```mermaid
graph TD
    User((User)) --> WebApp[Web Frontend - Vite/React]
    WebApp --> DuckDBWasm[DuckDB WASM / IndexedDB]
    WebApp --> WebRTC[WebRTC P2P Swarm]
    WebApp --> Tracker[Django Space-Time Tracker]
    
    subgraph "The Swarm & Local Storage"
        WebRTC <-->|Direct P2P Seeding| OtherPeers[Other Users in the same Zone]
        DuckDBWasm <-->|Sovereign Storage & Queries| LocalDB[(Local DuckDB Store)]
    end
    
    subgraph "Backend & Engine Infrastructure"
        Tracker --> Engine[Strata Core Engine - Python / DuckDB]
    end
    
    OtherPeers -.->|Signaling| Tracker
```

### Key Components
1. **Django (The Space-Time Tracker):** Django does not act as a centralized database for all messages. Instead, it acts as a **P2P Tracker (similar to a BitTorrent/WebTorrent tracker)**: it never stores messages, but coordinates WebRTC signaling and connects peers exploring the same area on the map.
2. **Web Frontend (Vite/React + WebRTC):** Provides a clean, message-first interface with a zero-tile offline orthographic globe (hierarchical Geohash level navigation) and a month/year epoch explorer. Once the Tracker connects you to peers, your browser discovers and seeds messages directly from them via WebRTC.
3. **DuckDB / IndexedDB (Embedded Local-First Storage):** Powers fast spatial-temporal queries, recursive thread reconstruction, and local storage metabolism in the browser (IndexedDB) and backend/CLI (`duckdb` in Python).
4. **Handshake Core (`crates/handshake-core` & `src/strata`):** Sovereign protocol logic (Ed25519 identity, RFC 8785 canonical JSON signing, closed schema validation, and deterministic InfoHash derivation) independent of the transport layer.

## Related & Inspiring Projects

Handshake shares philosophical DNA with several open, decentralized, and spatial-discovery projects that inform and inspire its design:

- **[BitChat (`permissionlesstech/bitchat`)](https://github.com/permissionlesstech/bitchat)** *(Public Domain)*: Decentralized Bluetooth LE mesh and Nostr messaging with no accounts or phone numbers. Its zero-tile offline orthographic globe (bundled Natural Earth geometry), hierarchical Geohash level selector, and calm `Matrix` / `Liquid Glass` interface directly inspired Handshake's spatial navigation and clean UI.
- **[Willow Protocol](https://willowprotocol.org/)**: Principled peer-to-peer data model and partial synchronization over multidimensional namespaces—a major reference for sovereign, demand-driven sync.
- **[Delta Chat](https://delta.chat/)**: Demonstrates how pragmatic, account-less, resilient messaging can thrive on open federated transports without centralized silos.
- **[Radio Garden](https://radio.garden/)**: A benchmark in intuitive planetary exploration where spinning the globe immediately tunes you into local voices.

While many of these projects focus on live, ephemeral messaging or streaming, **Handshake** focuses specifically on **space-time memory and emergent collective custody**—anchoring immutable signed messages across past archives, live present swarms, and future time capsules.

## Documentation

- [Architectural Invariants](docs/architecture-invariants.md): Foundational invariants for identity, space-time anchoring, topology, storage, and P2P sync.
- [Protocol Specification](docs/protocol.md): Full technical specification covering message schemas, signaling, and data synchronization.
- [Development & Testing Guide](docs/DEVELOPMENT.md): Local environment setup, running the Tracker & Web client, running test suites, and P2P synchronization verification.
