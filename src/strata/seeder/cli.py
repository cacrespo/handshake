"""CLI entrypoint for the optional 24/7 headless Handshake community seeder."""

from __future__ import annotations

import logging

import typer

from strata.seeder.config import DEFAULT_TRACKER_URL, SeederConfig, parse_geohashes, parse_stun_servers
from strata.seeder.node import run_seeder_sync

seeder_app = typer.Typer(
    name="strata-seeder",
    help="Optional 24/7 headless Handshake community seeder peer (zero-trust, client-sovereign).",
    add_completion=False,
)


@seeder_app.callback(invoke_without_command=True)
def main(
    tracker_url: str = typer.Option(
        DEFAULT_TRACKER_URL,
        "--tracker-url",
        envvar="HANDSHAKE_TRACKER_URL",
        help="WebSocket URL of the Space-Time Tracker (e.g. wss://handshake.cacrespo.xyz/ws/tracker/).",
    ),
    geohashes: str = typer.Option(
        "69y6z",
        "--geohashes",
        envvar="HANDSHAKE_SEEDER_GEOHASHES",
        help="Comma-separated Geohash cells to seed (max 9, e.g. '69y6z,69y7b').",
    ),
    max_messages: int = typer.Option(
        5000,
        "--max-messages",
        envvar="HANDSHAKE_SEEDER_MAX_MESSAGES",
        help="Maximum unpinned/untrusted messages retained locally (FIFO metabolism; 0 disables).",
    ),
    retention_days: int = typer.Option(
        30,
        "--retention-days",
        envvar="HANDSHAKE_SEEDER_RETENTION_DAYS",
        help="TTL retention window in days for unpinned/untrusted messages (0 disables).",
    ),
    max_per_author_per_epoch: int = typer.Option(
        100,
        "--max-per-author-per-epoch",
        envvar="HANDSHAKE_SEEDER_MAX_PER_AUTHOR_PER_EPOCH",
        help="Local spam protection cap: max messages accepted per author per YYYY-MM epoch (0 disables).",
    ),
    key_file: str = typer.Option(
        "./seeder-data/seeder.key",
        "--key-file",
        envvar="HANDSHAKE_SEEDER_KEY_FILE",
        help="Path to portable Ed25519 .key JSON identity file (auto-generated with 0600 perms if missing).",
    ),
    db_path: str = typer.Option(
        "./seeder-data/seeder.duckdb",
        "--db-path",
        envvar="HANDSHAKE_SEEDER_DB_PATH",
        help="Path to local DuckDB storage file.",
    ),
    stun_servers: str = typer.Option(
        "stun:stun.l.google.com:19302",
        "--stun-servers",
        envvar="HANDSHAKE_SEEDER_STUN_SERVERS",
        help="Comma-separated STUN server URLs for WebRTC ICE negotiation.",
    ),
    origin: str | None = typer.Option(
        None,
        "--origin",
        envvar="HANDSHAKE_SEEDER_ORIGIN",
        help="Optional HTTP Origin header sent on Tracker WebSocket connect.",
    ),
    verbose: bool = typer.Option(
        False,
        "--verbose",
        "-v",
        help="Enable verbose debug logging.",
    ),
) -> None:
    """Starts the optional headless community seeder peer."""
    logging.basicConfig(
        level=logging.DEBUG if verbose else logging.INFO,
        format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
        datefmt="%Y-%m-%d %H:%M:%S",
    )

    try:
        config = SeederConfig(
            tracker_url=tracker_url,
            geohashes=parse_geohashes(geohashes),
            max_messages=max_messages,
            retention_days=retention_days,
            max_per_author_per_epoch=max_per_author_per_epoch,
            key_file=key_file,
            db_path=db_path,
            stun_servers=parse_stun_servers(stun_servers),
            origin=origin,
        )
    except ValueError as exc:
        typer.secho(f"Configuration error: {exc}", fg=typer.colors.RED, err=True)
        raise typer.Exit(code=2) from exc

    run_seeder_sync(config)


def run() -> None:
    seeder_app()
