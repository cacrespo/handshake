"""Zero-trust cryptographic verification and portable .key identity helpers for the seeder."""

from __future__ import annotations

import copy
import json
import math
import os
import re
from typing import Any

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric import ed25519

from strata.core.identity import parse_private_key_bytes
from strata.core.models import MAX_MESSAGE_SIZE

HEX_64_RE = re.compile(r"^[0-9a-fA-F]{64}$")
HEX_128_RE = re.compile(r"^[0-9a-fA-F]{128}$")
GEOHASH_RE = re.compile(r"^[a-z0-9]{1,12}$")

ALLOWED_TOP_LEVEL_KEYS = frozenset({"version", "header", "anchor", "content"})
ALLOWED_HEADER_KEYS = frozenset({"author_pk", "parent_signature", "signature", "type", "owner_pk"})
ALLOWED_ANCHOR_KEYS = frozenset({"timestamp", "geohash", "coordinates", "proof"})
ALLOWED_COORDINATES_KEYS = frozenset({"lat", "lon"})
ALLOWED_PROOF_KEYS = frozenset({"type", "data"})
ALLOWED_CONTENT_KEYS = frozenset({"text", "attachments"})
ALLOWED_ATTACHMENT_KEYS = frozenset({"url", "sha256", "mime_type"})


def load_or_create_keyfile(key_file: str) -> tuple[ed25519.Ed25519PrivateKey, str]:
    """Loads an Ed25519 private key from a portable .key JSON file, or creates one with 0600 perms."""
    expanded = os.path.abspath(os.path.expanduser(key_file))
    if os.path.exists(expanded):
        priv_bytes = parse_private_key_bytes(expanded)
        priv_key = ed25519.Ed25519PrivateKey.from_private_bytes(priv_bytes)
        pub_hex = priv_key.public_key().public_bytes_raw().hex()
        return priv_key, pub_hex

    parent = os.path.dirname(expanded)
    if parent:
        os.makedirs(parent, exist_ok=True)

    priv_key = ed25519.Ed25519PrivateKey.generate()
    pub_hex = priv_key.public_key().public_bytes_raw().hex()
    priv_hex = priv_key.private_bytes_raw().hex()
    payload = {"public_key": pub_hex, "private_key": priv_hex}

    fd = os.open(expanded, os.O_CREAT | os.O_WRONLY | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        json.dump(payload, fh, indent=2)

    return priv_key, pub_hex


def sign_tracker_registration(
    peer_id: str,
    geohash: str,
    timestamp: int,
    private_key: ed25519.Ed25519PrivateKey,
) -> str:
    """Signs the Space-Time Tracker registration challenge: REGISTER:<peer_id>:<geohash>:<ts>."""
    challenge = f"REGISTER:{peer_id}:{geohash}:{int(timestamp)}".encode("utf-8")
    return private_key.sign(challenge).hex()


def canonical_signing_bytes(wire_msg: dict[str, Any], *, ensure_ascii: bool = False) -> bytes:
    """Builds RFC 8785 canonical JSON UTF-8 bytes excluding header.signature."""
    clone = copy.deepcopy(wire_msg)
    header = clone.get("header")
    if isinstance(header, dict):
        header.pop("signature", None)
    return json.dumps(
        clone,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=ensure_ascii,
    ).encode("utf-8")


def sign_wire_message(
    wire_msg: dict[str, Any], private_key: ed25519.Ed25519PrivateKey
) -> dict[str, Any]:
    """Signs a v1.0 wire message dictionary and returns a new dict with header.signature set."""
    result = copy.deepcopy(wire_msg)
    signing_bytes = canonical_signing_bytes(result, ensure_ascii=False)
    if len(signing_bytes) > MAX_MESSAGE_SIZE:
        raise ValueError(f"Message exceeds maximum size limit of {MAX_MESSAGE_SIZE} bytes")
    sig_hex = private_key.sign(signing_bytes).hex()
    result["header"]["signature"] = sig_hex
    return result


def verify_wire_message(
    wire_msg: Any, raw_size_bytes: int | None = None
) -> tuple[bool, str]:
    """
    Zero-trust verification pipeline for an incoming Handshake v1.0 wire message:
    1. Hard 64 KB size boundary check.
    2. Strict closed v1.0 schema enforcement (zero unrecognized fields).
    3. Field type & cryptographic format checks (declarative time: no clock skew rejection).
    4. RFC 8785 canonical reconstruction + detached Ed25519 signature verification.
    """
    if raw_size_bytes is not None and raw_size_bytes > MAX_MESSAGE_SIZE:
        return False, "PAYLOAD_TOO_LARGE"

    if not isinstance(wire_msg, dict):
        return False, "NOT_AN_OBJECT"

    # Strict closed top-level schema
    extra_top = set(wire_msg.keys()) - ALLOWED_TOP_LEVEL_KEYS
    if extra_top:
        return False, f"UNRECOGNIZED_TOP_LEVEL_FIELDS:{','.join(sorted(extra_top))}"

    version = wire_msg.get("version")
    if version is not None and version != "1.0":
        return False, f"UNSUPPORTED_VERSION:{version}"

    header = wire_msg.get("header")
    anchor = wire_msg.get("anchor")
    content = wire_msg.get("content")
    if not isinstance(header, dict) or not isinstance(anchor, dict) or not isinstance(content, dict):
        return False, "MISSING_CORE_TRIAD"

    # Strict closed sub-object schemas
    extra_header = set(header.keys()) - ALLOWED_HEADER_KEYS
    if extra_header:
        return False, f"UNRECOGNIZED_HEADER_FIELDS:{','.join(sorted(extra_header))}"

    extra_anchor = set(anchor.keys()) - ALLOWED_ANCHOR_KEYS
    if extra_anchor:
        return False, f"UNRECOGNIZED_ANCHOR_FIELDS:{','.join(sorted(extra_anchor))}"

    extra_content = set(content.keys()) - ALLOWED_CONTENT_KEYS
    if extra_content:
        return False, f"UNRECOGNIZED_CONTENT_FIELDS:{','.join(sorted(extra_content))}"

    # Validate header cryptographic fields
    author_pk = header.get("author_pk")
    signature = header.get("signature")
    parent_sig = header.get("parent_signature")
    if not isinstance(author_pk, str) or not HEX_64_RE.match(author_pk):
        return False, "INVALID_AUTHOR_PK"
    if not isinstance(signature, str) or not HEX_128_RE.match(signature):
        return False, "INVALID_SIGNATURE_FORMAT"
    if parent_sig is not None and (
        not isinstance(parent_sig, str) or not HEX_128_RE.match(parent_sig)
    ):
        return False, "INVALID_PARENT_SIGNATURE"

    owner_pk = header.get("owner_pk")
    if owner_pk is not None and (not isinstance(owner_pk, str) or not HEX_64_RE.match(owner_pk)):
        return False, "INVALID_OWNER_PK"

    # Validate space-time anchor (declarative time: any finite integer/numeric timestamp allowed)
    ts = anchor.get("timestamp")
    if isinstance(ts, bool) or not isinstance(ts, (int, float)) or not math.isfinite(ts):
        return False, "INVALID_TIMESTAMP"

    geohash = anchor.get("geohash")
    if not isinstance(geohash, str) or not GEOHASH_RE.match(geohash):
        return False, "INVALID_GEOHASH"

    coords = anchor.get("coordinates")
    if coords is not None:
        if not isinstance(coords, dict):
            return False, "INVALID_COORDINATES"
        extra_coords = set(coords.keys()) - ALLOWED_COORDINATES_KEYS
        if extra_coords:
            return False, f"UNRECOGNIZED_COORDINATES_FIELDS:{','.join(sorted(extra_coords))}"
        lat = coords.get("lat")
        lon = coords.get("lon")
        if (
            isinstance(lat, bool)
            or isinstance(lon, bool)
            or not isinstance(lat, (int, float))
            or not isinstance(lon, (int, float))
            or not math.isfinite(lat)
            or not math.isfinite(lon)
            or not (-90.0 <= float(lat) <= 90.0)
            or not (-180.0 <= float(lon) <= 180.0)
        ):
            return False, "INVALID_COORDINATES_BOUNDS"

    proof = anchor.get("proof")
    if proof is not None:
        if not isinstance(proof, dict):
            return False, "INVALID_PROOF"
        extra_proof = set(proof.keys()) - ALLOWED_PROOF_KEYS
        if extra_proof:
            return False, f"UNRECOGNIZED_PROOF_FIELDS:{','.join(sorted(extra_proof))}"

    # Validate content block
    text = content.get("text")
    if not isinstance(text, str):
        return False, "INVALID_CONTENT_TEXT"

    attachments = content.get("attachments")
    if attachments is not None:
        if not isinstance(attachments, list):
            return False, "INVALID_ATTACHMENTS"
        for att in attachments:
            if not isinstance(att, dict):
                return False, "INVALID_ATTACHMENT_ITEM"
            extra_att = set(att.keys()) - ALLOWED_ATTACHMENT_KEYS
            if extra_att:
                return False, f"UNRECOGNIZED_ATTACHMENT_FIELDS:{','.join(sorted(extra_att))}"
            if (
                not isinstance(att.get("url"), str)
                or not isinstance(att.get("sha256"), str)
                or not HEX_64_RE.match(att["sha256"])
                or not isinstance(att.get("mime_type"), str)
            ):
                return False, "INVALID_ATTACHMENT_FIELDS"

    # Canonical size check + Ed25519 signature verification
    try:
        canonical_utf8 = canonical_signing_bytes(wire_msg, ensure_ascii=False)
    except (TypeError, ValueError):
        return False, "CANONICALIZATION_FAILED"

    if len(canonical_utf8) > MAX_MESSAGE_SIZE:
        return False, "PAYLOAD_TOO_LARGE"

    try:
        pub_key = ed25519.Ed25519PublicKey.from_public_bytes(bytes.fromhex(author_pk))
        sig_bytes = bytes.fromhex(signature)
    except ValueError:
        return False, "INVALID_KEY_OR_SIGNATURE_BYTES"

    try:
        pub_key.verify(sig_bytes, canonical_utf8)
        return True, ""
    except InvalidSignature:
        # Backwards-compat fallback for legacy Python Message.get_signing_data() with ensure_ascii=True
        canonical_ascii = canonical_signing_bytes(wire_msg, ensure_ascii=True)
        if canonical_ascii != canonical_utf8 and len(canonical_ascii) <= MAX_MESSAGE_SIZE:
            try:
                pub_key.verify(sig_bytes, canonical_ascii)
                return True, ""
            except InvalidSignature:
                pass
        return False, "INVALID_SIGNATURE"
