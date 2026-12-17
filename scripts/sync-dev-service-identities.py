#!/usr/bin/env python3
"""Validate local service identities and synchronize receiver maps from their callers."""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SERVICE_ROOT = ROOT / "apps" / "backend" / "services"
RECEIVER_CALLERS = {
    "ai-gateway": ("admin", "canvas", "chat", "gateway", "knowledge", "tools"),
    "chat": ("runtime",),
    "admin": ("canvas", "chat"),
    "canvas": ("runtime",),
    "knowledge": ("runtime",),
    "runtime": ("chat", "canvas"),
    "tools": ("gateway", "runtime"),
    "runtime-sandbox": ("runtime",),
    "storage": ("admin", "canvas", "knowledge", "runtime", "tools"),
}
ASSIGNMENT = re.compile(r"^([A-Z][A-Z0-9_]*)=(.*)$")
CALLERS = sorted({caller for callers in RECEIVER_CALLERS.values() for caller in callers})


def read_env(path: Path) -> tuple[list[str], dict[str, str]]:
    lines = path.read_text(encoding="utf-8").splitlines()
    values: dict[str, str] = {}
    for line in lines:
        match = ASSIGNMENT.match(line)
        if match:
            values[match.group(1)] = match.group(2)
    return lines, values


def set_value(lines: list[str], key: str, value: str) -> list[str]:
    replacement = f"{key}={value}"
    for index, line in enumerate(lines):
        if line.startswith(f"{key}="):
            lines[index] = replacement
            return lines
    if lines and lines[-1] != "":
        lines.append("")
    lines.append(replacement)
    return lines


def local_envs() -> dict[str, Path]:
    paths = {service: SERVICE_ROOT / service / ".env" for service in set(CALLERS) | set(RECEIVER_CALLERS)}
    paths["runtime-sandbox"] = SERVICE_ROOT / "runtime" / ".env.sandbox"
    return paths


def current_caller_tokens(paths: dict[str, Path]) -> tuple[dict[str, str], list[str]]:
    tokens: dict[str, str] = {}
    errors: list[str] = []
    for service in CALLERS:
        path = paths[service]
        if not path.is_file():
            errors.append(f"{path.relative_to(ROOT)} is missing; run just install")
            continue
        _, values = read_env(path)
        if values.get("ENVIRONMENT", "development") != "development":
            errors.append(f"{path.relative_to(ROOT)} is not a development configuration")
            continue
        token = values.get("INTERNAL_API_TOKEN", "").strip()
        if not token or token == "dev-internal-token" or token in tokens.values():
            errors.append(f"{path.relative_to(ROOT)} requires a distinct service INTERNAL_API_TOKEN")
            continue
        tokens[service] = token
    return tokens, errors


def sync_receiver_maps(paths: dict[str, Path], caller_tokens: dict[str, str], fix: bool) -> list[str]:
    errors: list[str] = []
    for receiver, callers in RECEIVER_CALLERS.items():
        path = paths[receiver]
        if not path.is_file():
            continue
        lines, values = read_env(path)
        if values.get("ENVIRONMENT", "development") != "development":
            continue
        expected = {caller: caller_tokens[caller] for caller in callers}
        raw = values.get("INTERNAL_SERVICE_TOKENS")
        try:
            actual = json.loads(raw) if raw is not None else None
        except json.JSONDecodeError:
            errors.append(f"{path.relative_to(ROOT)} has invalid INTERNAL_SERVICE_TOKENS JSON")
            continue
        changes = {}
        if actual != expected:
            changes["INTERNAL_SERVICE_TOKENS"] = json.dumps(expected, separators=(",", ":"))
        # The resource grant recipient is independent of the inbound RPC allowlist.
        if receiver == "admin" and values.get("KNOWLEDGE_INTERNAL_API_TOKEN") != caller_tokens["knowledge"]:
            changes["KNOWLEDGE_INTERNAL_API_TOKEN"] = caller_tokens["knowledge"]
        if not changes:
            continue
        if not fix:
            errors.extend(
                f"{path.relative_to(ROOT)} {key} does not match current caller credentials" for key in changes
            )
            continue
        for key, value in changes.items():
            set_value(lines, key, value)
        path.write_text("\n".join(lines) + "\n", encoding="utf-8")
        print(f"  synchronized service credentials in {path.relative_to(ROOT)}")
    return errors


def check_sandbox_gateway(path: Path) -> list[str]:
    if not path.is_file():
        return []
    _, values = read_env(path)
    if values.get("ENVIRONMENT") != "development" or values.get("SANDBOX_BACKEND", "docker") != "docker":
        return []
    return [
        f"{path.relative_to(ROOT)} is missing {key}"
        for key in ("SANDBOX_EGRESS_GATEWAY_URL", "SANDBOX_EGRESS_AUTH_SECRET")
        if not values.get(key, "").strip()
    ]


def main() -> int:
    parser = argparse.ArgumentParser()
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--fix", action="store_true", help="synchronize development receiver maps")
    mode.add_argument("--sync-examples", action="store_true", help="synchronize receiver maps in templates only")
    args = parser.parse_args()
    paths = local_envs()
    if args.sync_examples:
        paths = {service: path.with_name(path.name + ".example") for service, path in paths.items()}
    caller_tokens, errors = current_caller_tokens(paths)
    errors.extend(check_sandbox_gateway(paths["runtime-sandbox"]))
    if not errors:
        errors = sync_receiver_maps(paths, caller_tokens, args.fix or args.sync_examples)
    if errors:
        for error in errors:
            print(f"✗ {error}", file=sys.stderr)
        return 1
    print("✓ Local development service identities are consistent")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
