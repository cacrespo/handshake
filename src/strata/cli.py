import logging
import time

import typer
from cryptography.hazmat.primitives.asymmetric import ed25519

from strata.core.engine import StrataEngine
from strata.core.geo import get_epoch_string, get_geohash
from strata.core.models import Message

# Basic logging configuration
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
    datefmt="%H:%M:%S",
)
logger = logging.getLogger("strata")

app = typer.Typer(help="Strata: Geographic P2P Swarms")


# Dummy key management for Hito 1
def get_or_create_key():
    # In a real app, this would be stored in a secure file
    priv = ed25519.Ed25519PrivateKey.generate()
    pub = priv.public_key()
    return priv, pub


@app.command()
def write(
    content: str = typer.Argument(..., help="The message to leave on the wall"),
    lat: float = typer.Option(..., help="Latitude"),
    lon: float = typer.Option(..., help="Longitude"),
    precision: int = typer.Option(7, help="Geohash precision"),
    anchored_to: str | None = typer.Option(
        None, help="Owner Public Key for anchored layers"
    ),
    storage_path: str = typer.Option("./storage", help="Path to storage"),
):
    """Leaves a digital trace at the specified location."""
    engine = StrataEngine(storage_path=storage_path)
    priv, pub = get_or_create_key()
    geohash = get_geohash(lat, lon, precision)

    msg = Message(
        author_pk=pub.public_bytes_raw(),
        geohash=geohash,
        content=content,
        message_type="ANCHORED" if anchored_to else "PUBLIC",
        owner_pk=bytes.fromhex(anchored_to) if anchored_to else None,
    )
    msg.sign(priv)

    # In a one-shot write, we just use the engine's storage to save it
    # and maybe trigger a quick swarm announcement if we were running a long process.
    # For Hito 1 simple CLI, engine.post_message is enough.
    engine.post_message(msg)

    typer.echo(f"🚀 Writing to {geohash} [Epoch: {get_epoch_string()}]")
    typer.echo("✅ Message signed and saved for propagation.")


@app.command()
def handshake(
    storage_path: str = typer.Option("./storage", help="Path to storage"),
    config_path: str = typer.Option("~/.strata", help="Path to config/identity"),
    port: int = typer.Option(6882, help="Gossip port"),
):
    """Broadcasts your signed identity to nearby peers to establish a contact."""
    engine = StrataEngine(
        storage_path=storage_path, config_path=config_path, gossip_port=port
    )
    pk_hex = engine.identity.get_public_key_hex()

    typer.echo("🤝 Initiating signed handshake...")
    typer.echo(f"🔑 Your Public Key: {pk_hex}")

    engine.sync.send_handshake(engine.identity)
    typer.echo("✅ Handshake broadcasted. Keep your node running to receive responses.")


contact_app = typer.Typer(help="Manage your trusted contacts")
app.add_typer(contact_app, name="contact")


@contact_app.command("add")
def contact_add(
    public_key: str = typer.Argument(..., help="The public key of the contact"),
    alias: str = typer.Argument(..., help="An alias for this contact"),
    config_path: str = typer.Option("~/.strata", help="Path to config/identity"),
):
    """Adds a new contact to your contact book."""
    from strata.core.identity import ContactBook

    cb = ContactBook(config_path=config_path)
    cb.add_contact(public_key, alias)
    typer.echo(f"✅ Contact added: {alias} ({public_key[:8]})")


@contact_app.command("list")
def contact_list(
    config_path: str = typer.Option("~/.strata", help="Path to config/identity"),
):
    """Lists all your trusted contacts."""
    from strata.core.identity import ContactBook

    cb = ContactBook(config_path=config_path)
    if not cb.contacts:
        typer.echo("📭 Your contact book is empty.")
        return

    typer.echo("👥 Trusted Contacts:")
    for pk, alias in cb.contacts.items():
        typer.echo(f"- {alias}: {pk}")


relay_app = typer.Typer(help="Manage your social relays (persistent seeding)")
app.add_typer(relay_app, name="relay")


@relay_app.command("add")
def relay_add(
    geohash: str = typer.Argument(..., help="The geohash you want to relay"),
    config_path: str = typer.Option("~/.strata", help="Path to config/identity"),
):
    """Adds a geohash to your persistent relay list."""
    from strata.core.geo import generate_info_hash, get_epoch_string
    from strata.core.relay import RelayManager

    rm = RelayManager(config_path=config_path)
    info_hash = generate_info_hash(geohash, get_epoch_string())
    rm.add_relay(info_hash)
    typer.echo(f"✅ Added relay for {geohash} (InfoHash: {info_hash[:8]}...)")


@relay_app.command("list")
def relay_list(
    config_path: str = typer.Option("~/.strata", help="Path to config/identity"),
):
    """Lists all swarms you are currently relaying."""
    from strata.core.relay import RelayManager

    rm = RelayManager(config_path=config_path)
    if not rm.relays:
        typer.echo("📭 You are not relaying any boards yet.")
        return

    typer.echo("📡 Persistent Relays (InfoHashes):")
    for r_hash in rm.relays:
        typer.echo(f"- {r_hash}")


@relay_app.command("remove")
def relay_remove(
    info_hash: str = typer.Argument(..., help="The InfoHash to stop relaying"),
    config_path: str = typer.Option("~/.strata", help="Path to config/identity"),
):
    """Stops relaying a specific swarm."""
    from strata.core.relay import RelayManager

    rm = RelayManager(config_path=config_path)
    rm.remove_relay(info_hash)
    typer.echo(f"✅ Removed relay for {info_hash}")


@app.command()
def presence(
    scan_time: int = typer.Option(5, help="How many seconds to scan for"),
    storage_path: str = typer.Option("./storage", help="Path to storage"),
    config_path: str = typer.Option("~/.strata", help="Path to config/identity"),
):
    """Scans for nearby verified peers using BLE."""
    engine = StrataEngine(storage_path=storage_path, config_path=config_path)

    typer.echo(f"🔍 Scanning for physical presence ({scan_time}s)...")
    engine.presence.start()

    try:
        time.sleep(scan_time)
        peers = engine.presence.get_nearby_peers()

        if not peers:
            typer.echo("📭 No verified peers detected nearby.")
            return

        typer.echo(f"📍 Detected {len(peers)} verified peers:")
        for p in peers:
            typer.echo(f"- {p['alias']} ({p['pk_hex'][:8]}...)")
            typer.echo(f"  Proximity: {p['proximity']} (RSSI: {p['rssi']})")
    finally:
        engine.presence.stop()


@app.command()
def read(
    lat: float = typer.Option(..., help="Latitude"),
    lon: float = typer.Option(..., help="Longitude"),
    precision: int = typer.Option(7, help="Geohash precision"),
    storage_path: str = typer.Option("./storage", help="Path to storage"),
    config_path: str = typer.Option("~/.strata", help="Path to config/identity"),
):
    """Reads messages from the local swarm for your current location."""
    engine = StrataEngine(storage_path=storage_path, config_path=config_path)
    geohash = get_geohash(lat, lon, precision)

    typer.echo(f"🔍 Reading layers at {geohash}")
    messages = engine.get_messages(lat, lon, precision)

    if not messages:
        typer.echo("📭 No messages found here yet.")
        return

    for i, m in enumerate(messages):
        time_str = time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(m.timestamp))
        author_alias = engine.contacts.get_alias(m.author_pk.hex())
        author_display = (
            f"{author_alias} ({m.author_pk.hex()[:8]})"
            if author_alias
            else f"{m.author_pk.hex()[:8]}..."
        )

        typer.echo(f"--- {i + 1} ---")
        typer.echo(f"🕒 {time_str}")
        typer.echo(f"👤 {author_display}")
        typer.echo(f"📝 {m.content}")
        typer.echo("")


@app.command()
def node(
    lat: float = typer.Option(..., help="Latitude"),
    lon: float = typer.Option(..., help="Longitude"),
    precision: int = typer.Option(7, help="Geohash precision"),
    port: int = typer.Option(6882, help="Gossip port"),
    p2p_port: int = typer.Option(6881, help="P2P port"),
    storage_path: str = typer.Option("./storage", help="Path to storage"),
    config_path: str = typer.Option("~/.strata", help="Path to config/identity"),
):
    """Starts a Strata node to seed and sync messages for a location."""
    engine = StrataEngine(
        storage_path=storage_path,
        config_path=config_path,
        gossip_port=port,
        p2p_port=p2p_port,
    )

    engine.start(lat, lon, precision)

    typer.echo(f"🌐 Node active for {get_geohash(lat, lon, precision)}")
    typer.echo(f"📡 Local Sync: Active on port {port}")
    typer.echo(f"📂 Storage: {storage_path}")
    typer.echo("Press Ctrl+C to stop.")

    try:
        while True:
            # We can show some stats from the engine here
            # For now, just keep it running
            time.sleep(5)
            # Maybe show peer count from one of the active swarms
            for info_hash in engine.active_info_hashes:
                status = engine.swarm.get_swarm_status(info_hash)
                if status:
                    stats = f"Peers: {status.num_peers} | Down: {status.download_rate / 1000:.1f}kB/s | Up: {status.upload_rate / 1000:.1f}kB/s"
                    typer.echo(stats)

    except KeyboardInterrupt:
        typer.echo("Shutting down...")
        engine.stop()


agent_app = typer.Typer(help="Autonomous agents for Handshake")
app.add_typer(agent_app, name="agent")

from strata.seeder.cli import seeder_app  # noqa: E402

app.add_typer(seeder_app, name="seeder")


@agent_app.command("news-crawl")
def news_crawl(
    once: bool = typer.Option(
        True,
        "--once/--daemon",
        help="Run crawl once or run continuously as a daemon",
    ),
    limit: int = typer.Option(
        5,
        "--limit",
        "-n",
        help="Maximum news items to crawl per feed",
    ),
    interval: int = typer.Option(
        300,
        "--interval",
        "-i",
        help="Interval in seconds for daemon mode (default: 300s)",
    ),
    storage_path: str = typer.Option(
        "./storage/strata.duckdb",
        help="Path to DuckDB database file",
    ),
    config_path: str = typer.Option(
        "~/.strata",
        help="Path to config/identity directory",
    ),
    seeding_storage_path: str | None = typer.Option(
        None,
        help="Optional path to StorageManager base directory for P2P swarm seeding",
    ),
):
    """
    Crawls Argentine news feeds, resolves spatio-temporal locations,
    signs graffiti messages with Ed25519 identity, and seeds them into DuckDB.
    """
    from strata.agents.crawler import ArgentineNewsAgent
    from strata.core.identity import IdentityManager
    from strata.core.storage import StorageManager, StrataStorage

    typer.echo("🇦🇷 Starting Argentine News Crawler & Spatio-Temporal Seeder Agent")
    typer.echo(f"📂 DuckDB Storage: {storage_path}")

    storage = StrataStorage(storage_path)
    identity_manager = IdentityManager(config_path)
    typer.echo(f"🔑 Agent Identity PK: {identity_manager.get_public_key_hex()}")

    storage_manager = None
    if seeding_storage_path:
        storage_manager = StorageManager(base_path=seeding_storage_path)
        typer.echo(f"📡 P2P Seeding directory: {seeding_storage_path}")

    agent = ArgentineNewsAgent(
        storage=storage,
        identity_manager=identity_manager,
        storage_manager=storage_manager,
    )

    if once:
        typer.echo(f"🔍 Running single crawl cycle (limit: {limit} items/feed)...")
        messages = agent.crawl_all(limit_per_feed=limit)
        typer.echo(
            f"✅ Crawl complete! Ingested {len(messages)} new graffitis into DuckDB."
        )
        for msg in messages[:5]:
            first_line = msg.content.splitlines()[0] if msg.content else "Graffiti"
            loc_name = msg.extra.get("resolved_location", {}).get("name", "")
            loc_label = f" ({loc_name})" if loc_name else ""
            typer.echo(f"  📍 [{msg.geohash}]{loc_label} {first_line}")
        if len(messages) > 5:
            typer.echo(f"  ... and {len(messages) - 5} more.")
    else:
        typer.echo(
            f"🔄 Running news agent in daemon mode (interval: {interval}s). Press Ctrl+C to stop."
        )
        try:
            agent.run_daemon(interval=interval, limit_per_feed=limit)
        except KeyboardInterrupt:
            typer.echo("\n🛑 News agent daemon stopped.")


if __name__ == "__main__":
    app()
