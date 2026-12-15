#!/usr/bin/env python3
"""Migrate and validate local development service identity credentials.

Known retired development caller credentials are migrated automatically. Explicit
custom caller credentials are preserved and, with ``--fix``, synchronized into
receiver maps so every local process uses the same identity graph.
"""

from __future__ import annotations

import argparse
import json
import re
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SERVICE_ROOT = ROOT / "apps" / "backend" / "services"
LEGACY_SHARED_TOKEN = "dev-internal-token"
DEFAULT_CALLER_TOKENS = {
    "gateway": "dev-gateway-internal-token",
    "admin": "dev-admin-internal-token",
    "canvas": "dev-canvas-internal-token",
    "chat": "dev-chat-internal-token",
    "knowledge": "dev-knowledge-internal-token",
    "runtime": "dev-runtime-internal-token",
    "tools": "dev-tools-internal-token",
}
LEGACY_CALLER_TOKENS = {
    "gateway": {LEGACY_SHARED_TOKEN},
    "admin": {LEGACY_SHARED_TOKEN},
    "canvas": {LEGACY_SHARED_TOKEN},
    "chat": {LEGACY_SHARED_TOKEN},
    "knowledge": {LEGACY_SHARED_TOKEN},
    "tools": {LEGACY_SHARED_TOKEN},
    "runtime": {LEGACY_SHARED_TOKEN, "dev-chat-internal-token"},
}
RECEIVER_CALLERS = {
    "ai-gateway": ("admin", "canvas", "chat", "gateway", "knowledge", "tools"),
    "chat": ("runtime",),
    "admin": ("canvas", "chat"),
    "canvas": ("runtime",),
    "knowledge": ("runtime",),
    "runtime": ("chat",),
    "tools": ("gateway", "runtime"),
    "runtime-sandbox": ("runtime",),
    "storage": ("admin", "canvas", "knowledge", "runtime", "tools"),
}
ASSIGNMENT = re.compile(r"^([A-Z][A-Z0-9_]*)=(.*)$")
LOCAL_CONNECTION_DEFAULTS = {
    "admin": {
        "AI_GATEWAY_RPC_TARGET": "localhost:9017",
        "STORAGE_RPC_TARGET": "localhost:9013",
    },
    "canvas": {
        "ADMIN_RPC_TARGET": "localhost:9001",
        "AI_GATEWAY_RPC_TARGET": "localhost:9017",
        "STORAGE_RPC_TARGET": "localhost:9013",
    },
    "chat": {
        "ADMIN_RPC_TARGET": "localhost:9001",
        "AI_GATEWAY_RPC_TARGET": "localhost:9017",
    },
    "runtime": {"TOOLS_SERVICE_URL": "http://localhost:8011", "STORAGE_SERVICE_URL": "http://localhost:8013"},
    "gateway": {
        "TOOLS_SERVICE_URL": "http://localhost:8011",
        "AI_GATEWAY_SERVICE_URL": "http://localhost:8017",
        "INTERNAL_API_TOKEN": DEFAULT_CALLER_TOKENS["gateway"],
    },
    "knowledge": {
        "AI_GATEWAY_RPC_TARGET": "localhost:9017",
        "STORAGE_RPC_TARGET": "localhost:9013",
    },
}
RETIRED_LOCAL_KEYS = {
    "runtime": {"RUNTIME_WORKER_URL"},
    "admin": {"ARK_API_KEY", "STORAGE_SERVICE_URL"},
    "canvas": {"ADMIN_SERVICE_URL", "STORAGE_SERVICE_URL"},
    "knowledge": {"ADMIN_SERVICE_URL", "STORAGE_SERVICE_URL"},
}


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


def remove_keys(lines: list[str], keys: set[str]) -> list[str]:
    return [line for line in lines if not ((match := ASSIGNMENT.match(line)) and match.group(1) in keys)]


def local_envs() -> dict[str, Path]:
    paths = {service: SERVICE_ROOT / service / ".env" for service in set(DEFAULT_CALLER_TOKENS) | set(RECEIVER_CALLERS)}
    paths["runtime-sandbox"] = SERVICE_ROOT / "runtime" / ".env.sandbox"
    return paths


def migrate_tools_configuration(paths: dict[str, Path]) -> list[str]:
    tools = paths["tools"]
    runtime = paths["runtime"]
    if not tools.is_file():
        template = tools.with_name(".env.example")
        if not template.is_file():
            return [f"{template.relative_to(ROOT)} is required for the local Tools environment"]
        shutil.copyfile(template, tools)
        print(f"  created {tools.relative_to(ROOT)} from its development template")
    if not runtime.is_file():
        return []
    source, old = read_env(runtime)
    target, new = read_env(tools)
    if any(env.get("ENVIRONMENT", "development") != "development" for env in (old, new)):
        return []
    keys = {"EXA_API_KEY", "TAVILY_API_KEY"} & old.keys()
    for key in sorted(keys):
        if old[key] and new.get(key) and old[key] != new[key]:
            return [f"Runtime and Tools have conflicting local values for {key}"]
        if old[key]:
            set_value(target, key, old[key])
    if keys:
        tools.write_text("\n".join(target) + "\n", encoding="utf-8")
        runtime.write_text("\n".join(remove_keys(source, keys)) + "\n", encoding="utf-8")
        print("  moved development search configuration to Tools")
    return []


def migrate_ai_gateway_configuration(paths: dict[str, Path]) -> list[str]:
    errors: list[str] = []
    ai_gateway = paths["ai-gateway"]
    if not ai_gateway.is_file():
        template = ai_gateway.with_name(".env.example")
        if not template.is_file():
            return [f"{template.relative_to(ROOT)} is required to create the local AI Gateway environment"]
        shutil.copyfile(template, ai_gateway)
        print(f"  created {ai_gateway.relative_to(ROOT)} from its development template")

    admin = paths["admin"]
    if admin.is_file():
        _, admin_values = read_env(admin)
        ark_api_key = admin_values.get("ARK_API_KEY", "").strip()
        if ark_api_key:
            gateway_lines, gateway_values = read_env(ai_gateway)
            existing = gateway_values.get("ARK_API_KEY", "").strip()
            if existing and existing != ark_api_key:
                errors.append(
                    "Admin and AI Gateway local environments contain different ARK_API_KEY values; "
                    "refusing to choose one"
                )
            else:
                set_value(gateway_lines, "ARK_API_KEY", ark_api_key)
                ai_gateway.write_text("\n".join(gateway_lines) + "\n", encoding="utf-8")
                print("  moved the local Ark credential from Admin to AI Gateway")

    if errors:
        return errors

    for service, defaults in LOCAL_CONNECTION_DEFAULTS.items():
        path = paths[service]
        if not path.is_file():
            continue
        lines, values = read_env(path)
        if values.get("ENVIRONMENT", "development") != "development":
            continue
        changed = False
        for key, value in defaults.items():
            if key not in values:
                set_value(lines, key, value)
                changed = True
        retired = RETIRED_LOCAL_KEYS.get(service, set())
        if any(key in values for key in retired):
            lines = remove_keys(lines, retired)
            changed = True
        if changed:
            path.write_text("\n".join(lines) + "\n", encoding="utf-8")
            print(f"  synchronized AI Gateway dependencies in {path.relative_to(ROOT)}")
    return []


def migrate_legacy_tokens(paths: dict[str, Path]) -> None:
    for service, expected in DEFAULT_CALLER_TOKENS.items():
        path = paths[service]
        if not path.is_file():
            continue
        lines, values = read_env(path)
        if values.get("ENVIRONMENT", "development") != "development":
            continue
        if values.get("INTERNAL_API_TOKEN") not in LEGACY_CALLER_TOKENS[service]:
            continue
        set_value(lines, "INTERNAL_API_TOKEN", expected)
        path.write_text("\n".join(lines) + "\n", encoding="utf-8")
        print(f"  migrated {path.relative_to(ROOT)} from the retired shared development token")


def current_caller_tokens(paths: dict[str, Path]) -> tuple[dict[str, str], list[str]]:
    tokens: dict[str, str] = {}
    errors: list[str] = []
    for service, fallback in DEFAULT_CALLER_TOKENS.items():
        path = paths[service]
        if not path.is_file():
            tokens[service] = fallback
            continue
        _, values = read_env(path)
        if values.get("ENVIRONMENT", "development") != "development":
            continue
        token = values.get("INTERNAL_API_TOKEN", fallback).strip()
        if not token:
            errors.append(f"{path.relative_to(ROOT)} has an empty INTERNAL_API_TOKEN")
            continue
        if token in LEGACY_CALLER_TOKENS[service]:
            errors.append(f"{path.relative_to(ROOT)} still uses a retired development credential")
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
        if raw is None and fix:
            set_value(
                lines,
                "INTERNAL_SERVICE_TOKENS",
                json.dumps(expected, separators=(",", ":")),
            )
            path.write_text("\n".join(lines) + "\n", encoding="utf-8")
            print(f"  added caller map to {path.relative_to(ROOT)}")
            continue
        if raw is None:
            errors.append(f"{path.relative_to(ROOT)} is missing INTERNAL_SERVICE_TOKENS")
            continue
        try:
            actual = json.loads(raw)
        except json.JSONDecodeError:
            errors.append(f"{path.relative_to(ROOT)} has invalid INTERNAL_SERVICE_TOKENS JSON")
            continue
        if actual != expected:
            if fix:
                set_value(lines, "INTERNAL_SERVICE_TOKENS", json.dumps(expected, separators=(",", ":")))
                path.write_text("\n".join(lines) + "\n", encoding="utf-8")
                print(f"  synchronized caller map in {path.relative_to(ROOT)}")
                continue
            errors.append(f"{path.relative_to(ROOT)} INTERNAL_SERVICE_TOKENS does not match current caller credentials")
    return errors


def sync_sandbox_gateway(path: Path, fix: bool) -> list[str]:
    template = path.with_suffix(".sandbox.example")
    if not path.is_file() or not template.is_file():
        return []
    lines, values = read_env(path)
    if values.get("ENVIRONMENT") != "development" or values.get("SANDBOX_BACKEND", "docker") != "docker":
        return []
    _, defaults = read_env(template)
    missing = [key for key in ("SANDBOX_EGRESS_GATEWAY_URL", "SANDBOX_EGRESS_AUTH_SECRET") if key not in values]
    retired = "SANDBOX_PROXY_URL"
    if fix and (missing or retired in values):
        lines = [line for line in lines if not ((match := ASSIGNMENT.match(line)) and match.group(1) == retired)]
        for key in missing:
            set_value(lines, key, defaults[key])
        path.write_text("\n".join(lines) + "\n", encoding="utf-8")
        return []
    errors = [f"{path.relative_to(ROOT)} is missing {key}" for key in missing]
    if retired in values:
        errors.append(f"{path.relative_to(ROOT)} still uses the retired {retired}")
    return errors


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--fix",
        action="store_true",
        help="migrate legacy caller credentials and synchronize local receiver maps",
    )
    parser.add_argument(
        "--sync-examples", action="store_true", help="generate workload bindings in development templates only"
    )
    args = parser.parse_args()
    paths = local_envs()
    if args.sync_examples:
        templates = {service: path.with_name(path.name + ".example") for service, path in paths.items()}
        for service, settings in {
            "gateway": {"TOOLS_SERVICE_URL": "http://localhost:8011"},
            "runtime": {"TOOLS_SERVICE_URL": "http://localhost:8011", "STORAGE_SERVICE_URL": "http://localhost:8013"},
            "tools": {
                "AI_GATEWAY_RPC_TARGET": "localhost:9017",
                "POSTGRES_USER": "tools",
                "POSTGRES_PASSWORD": "tools",
                "POSTGRES_DATABASE": "tools",
                "INTERNAL_API_TOKEN": DEFAULT_CALLER_TOKENS["tools"],
                "EXA_API_KEY": "",
                "TAVILY_API_KEY": "",
            },
        }.items():
            path = templates[service]
            lines, _ = read_env(path)
            if service == "tools":
                lines[0] = "# Platform media and search"
            if service == "runtime":
                lines[0] = "# Runtime server (sandbox: .env.sandbox)"
                lines = remove_keys(lines, {"RUNTIME_WORKER_URL", "EXA_API_KEY", "TAVILY_API_KEY"})
            for key, value in settings.items():
                set_value(lines, key, value)
            path.write_text("\n".join(lines) + "\n", encoding="utf-8")
        return int(bool(sync_receiver_maps(templates, DEFAULT_CALLER_TOKENS, True)))
    if args.fix:
        errors = migrate_tools_configuration(paths) or migrate_ai_gateway_configuration(paths)
        if errors:
            for error in errors:
                print(f"✗ {error}", file=sys.stderr)
            return 1
        migrate_legacy_tokens(paths)
    caller_tokens, errors = current_caller_tokens(paths)
    errors.extend(sync_sandbox_gateway(paths["runtime-sandbox"], args.fix))
    errors.extend(sync_receiver_maps(paths, caller_tokens, args.fix))
    if errors:
        for error in errors:
            print(f"✗ {error}", file=sys.stderr)
        print(
            "  Run: python3 scripts/sync-dev-service-identities.py --fix",
            file=sys.stderr,
        )
        return 1
    print("✓ Local development service identities are consistent")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
