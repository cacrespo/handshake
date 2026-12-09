# Handshake Development & Testing Guide

This guide covers setting up the local development environment, running the system components, executing automated test suites, and performing P2P synchronization verification across clients.

---

## 1. Prerequisites & Environment Setup

Handshake uses modern, reproducible tooling across its Python engine and TypeScript web client.

### Requirements:
*   **Python 3.13+** with **[uv](https://docs.astral.sh/uv/)** for fast, deterministic dependency management.
*   **Rust 1.75+** and **Cargo** for the sovereign native core engine (`crates/handshake-core`).
*   **Node.js 20+** and **npm** for the web frontend.

### Quick Start:
```bash
# Clone the repository
git clone https://github.com/cacrespo/handshake.git
cd handshake

# 1. Setup Python virtual environment and dependencies
uv sync

# 2. Setup Web Client dependencies
cd web
npm install
cd ..
```

---

## 2. Running Components Locally

Handshake consists of two primary runtime components for the Web MVP:
1.  **Space-Time Tracker Server (Django Channels / WebSocket):** Ephemeral matchmaking and P2P signaling coordinator.
2.  **Web Client (Vite / React):** Client interface with embedded local storage and direct WebRTC DataChannel transport.

### Step 1: Start the Tracker Server
In your first terminal:
```bash
uv run python src/manage.py runserver 0.0.0.0:8000
```
*The tracker will listen on `ws://localhost:8000/ws/tracker/`.*

### Step 2: Start the Web Client
In a second terminal:
```bash
cd web
npm run dev
```
*Open `http://localhost:5173` in your browser.*

---

## 3. Automated Test Suites & Continuous Verification

Before committing or submitting a pull request, run all verification suites from the repository root:

### 1. Python Unit & Cross-Language Tests
Runs core engine tests, cryptographic signature verification, and cross-language compatibility tests:
```bash
uv run pytest
```

### 2. Rust Core Engine Unit & Vector Tests
Verifies native cryptographic primitives, RFC 8785 canonical serialization, closed triad schema parsing, and Swarm InfoHash generation:
```bash
cargo test
```

### 3. Documentation Consistency & Architectural Drift Verifier
Ensures all Markdown links, architectural invariants, relational schemas, and serialization structures remain consistent:
```bash
uv run python scripts/verify_docs_consistency.py
```

### 4. Web Client Unit Tests & TypeScript Build
Verifies web sync logic, storage managers, utility functions, and production compilation:
```bash
cd web
npm test -- --run
npm run build
cd ..
```

---

## 4. Multi-Client P2P Verification (WebRTC)

To verify real-time, serverless peer-to-peer data synchronization:

1.  Start the Tracker server and Vite web client as described in Section 2.
2.  Open **two separate browser windows** (or one normal and one incognito window) pointing to `http://localhost:5173`.
3.  In both windows, ensure each client generates or loads an Ed25519 identity.
4.  Navigate both windows to the same geographical area (e.g. Buenos Aires, Obelisco) and temporal day.
5.  Check the live HUD indicator: the Tracker should match both peers in the same spatial cell (`geohash[:5]`) and establish a direct WebRTC DataChannel labeled `"handshake-sync"`.
6.  **Publish a message in Window A:**
    - Click *"Publicar Mensaje"*, write a message, and publish.
7.  **Verify instant sync in Window B:**
    - The message will be announced via inventory negotiation and rendered on the map and timeline in Window B directly over WebRTC, without ever touching central database storage.

---

## 5. Reference Storage Engine Implementation (DuckDB SQL)

For the Python CLI and background node engine (`src/strata/core/storage.py`), local sovereign persistence is implemented using an embedded [DuckDB](https://duckdb.org/) database. Other clients (such as the web frontend with IndexedDB or mobile with SQLite) may choose alternative engines as long as they satisfy the data model and metabolism requirements defined in [Protocol Specification](protocol.md#6-sovereign-storage-and-metabolism-specification).

### Reference Database Schemas:

#### 1. Messages Table (`graffitis`)
```sql
CREATE TABLE IF NOT EXISTS graffitis (
    signature VARCHAR PRIMARY KEY,         -- Unique Ed25519 message signature
    author_pk VARCHAR NOT NULL,           -- Author public key
    parent_signature VARCHAR,             -- Parent message signature (for threads)
    timestamp BIGINT NOT NULL,            -- UNIX timestamp
    geohash VARCHAR NOT NULL,             -- Spatial geohash (e.g. 'dr5reg6')
    lat DOUBLE NOT NULL,                  -- Latitude
    lon DOUBLE NOT NULL,                  -- Longitude
    content_text TEXT NOT NULL,           -- Message text content
    attachments_json JSON,                -- Serialized multimedia attachments
    is_pinned BOOLEAN DEFAULT FALSE,      -- Pinned flag for storage custody
    raw_json JSON NOT NULL                -- Canonical JSON payload for P2P re-seeding
);

CREATE INDEX IF NOT EXISTS idx_spatial ON graffitis(geohash);
CREATE INDEX IF NOT EXISTS idx_time ON graffitis(timestamp);
CREATE INDEX IF NOT EXISTS idx_parent ON graffitis(parent_signature);
```

#### 2. Trusted Handshakes Table (`trusted_handshakes`)
```sql
CREATE TABLE IF NOT EXISTS trusted_handshakes (
    public_key VARCHAR PRIMARY KEY,      -- Ed25519 public key of contact
    alias VARCHAR,                      -- Locally assigned alias/name
    added_at BIGINT NOT NULL,           -- UNIX timestamp when handshake was established
    qr_verified BOOLEAN DEFAULT TRUE    -- Verified via QR exchange or local pairing
);
```

### Reference Queries:

1. **Space-Time Retrieval for Viewport:**
   ```sql
   SELECT * FROM graffitis
   WHERE geohash LIKE 'dr5re%'
     AND timestamp BETWEEN :start_ts AND :end_ts
   ORDER BY timestamp DESC;
   ```

2. **Recursive Conversation Thread Reconstruction:**
   ```sql
   WITH RECURSIVE thread AS (
       SELECT * FROM graffitis WHERE signature = :target_signature
       UNION ALL
       SELECT g.* FROM graffitis g
       JOIN thread t ON g.parent_signature = t.signature
   )
   SELECT * FROM thread ORDER BY timestamp ASC;
   ```

3. **Storage Metabolism and Purge Policy (Configurable Limit):**
   ```sql
   -- Purge oldest messages that are neither pinned nor from trusted Handshake contacts
   DELETE FROM graffitis
   WHERE is_pinned = FALSE
     AND author_pk NOT IN (SELECT public_key FROM trusted_handshakes)
     AND signature IN (
         SELECT signature FROM graffitis
         WHERE is_pinned = FALSE
           AND author_pk NOT IN (SELECT public_key FROM trusted_handshakes)
         ORDER BY timestamp ASC
         LIMIT :purge_count
     );
   ```

---

## 6. Production Container Deployment (Tracker + Web SPA)

Handshake ships a multi-stage [`Dockerfile`](../Dockerfile) and [`docker-compose.yml`](../docker-compose.yml) that bundle the compiled Vite Web Client and the hardened Django Channels / Daphne ASGI Space-Time Tracker into a single container while strictly preserving **Invariant 3** (zero centralized message persistence).

### Build & Run Locally via Docker

```bash
# Build the multi-stage image (Node 22 frontend build + Python 3.13/uv Daphne runtime)
docker compose build

# Start on host port 8001 -> container ASGI port 8000
DJANGO_SECRET_KEY="$(openssl rand -hex 32)" docker compose up -d

# Verify operational health
curl -fsS http://127.0.0.1:8001/healthz
```

### Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `DJANGO_DEBUG` | `false` (container) | Disables Django debug mode in production. |
| `DJANGO_SECRET_KEY` | *(required in prod)* | Secret signing key for Django internals. |
| `ALLOWED_HOSTS` | `handshake.cacrespo.xyz,localhost,127.0.0.1` | Comma-separated hostnames accepted by ASGI/HTTP. |
| `ALLOWED_ORIGINS` | `https://handshake.cacrespo.xyz,https://hurlingham.xyz` | Comma-separated origins allowed for HTTP CORS and WebSocket `Origin` checks. |
| `TRACKER_MAX_CELLS` | `9` | Max Geohash cells a single peer may subscribe to simultaneously. |
| `TRACKER_REGISTER_RATE_LIMIT` | `20` | Max `register` events per client per 60s window. |
| `TRACKER_SIGNAL_RATE_LIMIT` | `180` | Max WebRTC `signal` forwards per peer per 60s window. |

### Reference VPS + Cloudflare + Watchtower Topology

1. **Docker Hub / Watchtower:** Build and push `lvccrespo/handshake:latest`; `docker-compose.yml` carries `com.centurylinklabs.watchtower.enable=true` for automatic rolling updates.
2. **Isolated Host Port:** Maps `8001:8000` on the VPS so it coexists cleanly with other web services on port `8000`.
3. **Cloudflare DNS & Origin Rule:** Point `handshake.cacrespo.xyz` (proxied) to the VPS IP, enable WebSockets in Cloudflare Network settings, and configure an Origin Rule routing `handshake.cacrespo.xyz` traffic to destination port `8001`.
4. **End-to-End Verification:** Open `https://handshake.cacrespo.xyz` from two distinct networks (e.g. Wi-Fi + 4G/5G), verify `wss://handshake.cacrespo.xyz/ws/tracker/` connects cleanly, and publish a message to verify direct WebRTC P2P sync.

---

## 7. Optional 24/7 Headless Community Seeder Peer

Under **Invariant 4**, persistence is emergent across sovereign peers. Communities that want continuous availability during quiet hours (without adding centralized storage to the Space-Time Tracker — preserving **Invariant 3**) can optionally run the headless seeder peer (`src/strata/seeder/`).

The seeder is a regular sovereign client with its own portable `.key` Ed25519 identity, connecting to the Tracker via WebSocket and exchanging verified messages over direct WebRTC DataChannels (`handshake-sync`) with browser and native peers.

### Run Locally via CLI

```bash
# Install optional seeder runtime dependencies (websockets + aiortc)
uv sync --extra seeder

# Start seeding chosen Geohash cells (e.g., Hurlingham cells 69y6z and 69y7b)
uv run strata-seeder \
  --tracker-url wss://handshake.cacrespo.xyz/ws/tracker/ \
  --geohashes 69y6z,69y7b \
  --max-messages 5000 \
  --retention-days 30 \
  --max-per-author-per-epoch 100 \
  --key-file ./seeder-data/seeder.key \
  --db-path ./seeder-data/seeder.duckdb
```

### Run via Docker Compose

```bash
docker compose -f docker-compose.seeder.yml up -d --build
```

