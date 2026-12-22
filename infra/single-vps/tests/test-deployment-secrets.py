"""Deployment credentials must reach every receiver and survive re-rendering."""

import contextlib
import hashlib
import importlib.util
import io
import json
import os
import re
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import yaml

ROOT = Path(__file__).resolve().parents[3]
VPS = ROOT / "infra/single-vps"
REPORT_KEYS = {"RUNTIME_I18N_APP_ID", "RUNTIME_I18N_APP_SECRET", "RUNTIME_I18N_SESSION_ID"}


class DeploymentSecretsTest(unittest.TestCase):
    def test_postgres_init_migrates_ai_gateway_with_its_service_identity(self):
        source = (VPS / "postgres-init.sh").read_text()
        services = re.search(r'^SERVICES="([^"]+)"$', source, re.MULTILINE)
        image = (VPS / "Dockerfile.db-init").read_text()

        self.assertIsNotNone(services)
        self.assertIn("ai_gateway", services.group(1).split())
        self.assertEqual(set(services.group(1).split()), set(re.findall(r"/schema/([a-z_]+)/migrations", image)))
        self.assertIn('DATABASE_NAME="$svc" DATABASE_USER="$svc" DATABASE_PASSWORD="$password"', source)

    def test_workflow_db_init_uses_image_absolute_cli_path(self):
        compose = yaml.safe_load((VPS / "docker-compose.prod.yml").read_text())

        self.assertEqual(
            compose["services"]["workflow-db-init"]["command"],
            ["node", "/app/node_modules/@workflow/world-postgres/bin/setup.js"],
        )

    def test_service_check_rejects_rpc_target_drift(self):
        spec = importlib.util.spec_from_file_location("check_services", ROOT / "scripts/check-services.py")
        checker = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(checker)
        services = checker.load_services()
        checker.validate_binding_environment(services)
        compose = yaml.safe_load((VPS / "docker-compose.prod.yml").read_text())
        compose["services"]["knowledge"]["environment"]["ADMIN_RPC_TARGET"] = "admin:8001"
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "compose.yml"
            path.write_text(yaml.safe_dump(compose))
            with (
                patch.object(checker, "SINGLE_VPS_PATH", path),
                contextlib.redirect_stderr(io.StringIO()),
                self.assertRaises(SystemExit),
            ):
                checker.validate_binding_environment(services)

    def test_service_check_rejects_missing_tools_rpc_target(self):
        spec = importlib.util.spec_from_file_location("check_services", ROOT / "scripts/check-services.py")
        checker = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(checker)
        services = checker.load_services()
        compose = yaml.safe_load((VPS / "docker-compose.prod.yml").read_text())
        del compose["services"]["tools"]["environment"]["STORAGE_RPC_TARGET"]
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "compose.yml"
            path.write_text(yaml.safe_dump(compose))
            with (
                patch.object(checker, "SINGLE_VPS_PATH", path),
                contextlib.redirect_stderr(io.StringIO()),
                self.assertRaises(SystemExit),
            ):
                checker.validate_binding_environment(services)

    def test_service_check_rejects_rpc_token_value_mismatch(self):
        spec = importlib.util.spec_from_file_location("check_services", ROOT / "scripts/check-services.py")
        checker = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(checker)
        services = checker.load_services()
        original = checker.env_from_example

        def mismatched(service_id):
            values = original(service_id)
            if service_id == "canvas":
                values = {**values, "INTERNAL_API_TOKEN": "mismatched-canvas-token"}
            return values

        with (
            patch.object(checker, "env_from_example", mismatched),
            contextlib.redirect_stderr(io.StringIO()),
            self.assertRaises(SystemExit),
        ):
            checker.validate_service_identities(services)

    def test_service_check_rejects_missing_tools_network_policy(self):
        spec = importlib.util.spec_from_file_location("check_services", ROOT / "scripts/check-services.py")
        checker = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(checker)
        services = checker.load_services()
        policies = list(yaml.safe_load_all((ROOT / "infra/k8s/base/network-policy.yaml").read_text()))
        storage_policy = next(item for item in policies if item["metadata"]["name"] == "allow-storage-consumers")
        values = storage_policy["spec"]["ingress"][0]["from"][0]["podSelector"]["matchExpressions"][0]["values"]
        values.remove("tools")
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "network-policy.yaml"
            path.write_text(yaml.safe_dump_all(policies))
            with (
                patch.object(checker, "K8S_NETWORK_POLICY_PATH", path),
                contextlib.redirect_stderr(io.StringIO()),
                self.assertRaises(SystemExit),
            ):
                checker.validate_k8s_network_bindings(services)

    def test_rollback_can_pin_migration_image_independently(self):
        compose = VPS / "docker-compose.prod.yml"
        required = set(re.findall(r"\$\{([A-Z][A-Z0-9_]*):\?", compose.read_text()))
        with tempfile.TemporaryDirectory() as directory:
            env_file = Path(directory) / "compose.env"
            env_file.write_text("\n".join(f"{key}=test-only" for key in required))
            env = {
                **os.environ,
                "IMAGE_REGISTRY": "example.invalid/test",
                "IMAGE_TAG": "old-app",
                "PUBLIC_PORT": "8080",
            }
            env.pop("DB_INIT_IMAGE_TAG", None)
            for migration_tag in (None, "new-schema"):
                if migration_tag:
                    env["DB_INIT_IMAGE_TAG"] = migration_tag
                result = subprocess.run(
                    [
                        "docker",
                        "compose",
                        "--env-file",
                        str(env_file),
                        "-f",
                        str(compose),
                        "config",
                        "--format",
                        "json",
                    ],
                    env=env,
                    capture_output=True,
                    text=True,
                    check=True,
                )
                services = json.loads(result.stdout)["services"]
                self.assertEqual(services["canvas"]["image"], "example.invalid/test/canvas:old-app")
                self.assertEqual(
                    services["db-init"]["image"],
                    f"example.invalid/test/db-init:{migration_tag or 'old-app'}",
                )

    def test_signing_key_is_generated_once(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)
            shutil.copy(VPS / "render-env.sh", path)
            (path / ".env.secrets").write_text(
                "EXISTING_KEY=keep-me\nASSET_SIGNING_KEY=" + "ab" * 24 + "\nASSET_POSTGRES_PASSWORD=" + "cd" * 24 + "\n"
            )
            (path / "age.key").touch()
            (path / "secrets.sops.env").touch()
            (path / "ai-gateway.secrets.sops.env").touch()
            (path / "sops").write_text("#!/bin/sh\nexit 0\n")
            (path / "sops").chmod(0o700)
            env = dict(
                os.environ,
                PATH=f"{path}:{os.environ['PATH']}",
                IMAGE_REGISTRY="example.invalid/test",
                IMAGE_TAG="old-app",
                DB_INIT_IMAGE_TAG="new-schema",
                PUBLIC_GATEWAY_URL="https://example.invalid",
                SOPS_AGE_KEY_FILE=str(path / "age.key"),
            )

            def render():
                subprocess.run(
                    ["bash", str(path / "render-env.sh")],
                    env=env,
                    cwd=path,
                    capture_output=True,
                    check=True,
                )
                return dict(line.split("=", 1) for line in (path / ".env.secrets").read_text().splitlines())

            first = render()
            self.assertIn("DB_INIT_IMAGE_TAG=new-schema", (path / ".env").read_text())
            self.assertIn("STORAGE_SIGNING_KEY", first)
            self.assertEqual(first["STORAGE_SIGNING_KEY"], "ab" * 24)
            self.assertEqual(first["STORAGE_POSTGRES_PASSWORD"], "cd" * 24)
            self.assertNotIn("ASSET_SIGNING_KEY", first)
            self.assertNotIn("ASSET_POSTGRES_PASSWORD", first)
            self.assertGreaterEqual(len(first["STORAGE_SIGNING_KEY"]), 32)
            self.assertEqual(render(), first)
            self.assertIn(
                f"STORAGE_SIGNING_KEY={first['STORAGE_SIGNING_KEY']}",
                (path / ".env").read_text(),
            )
            self.assertEqual((path / ".env.secrets").stat().st_mode & 0o777, 0o600)
            conflicting = (path / ".env.secrets").read_text() + "ASSET_SIGNING_KEY=different\n"
            (path / ".env.secrets").write_text(conflicting)
            with self.assertRaises(subprocess.CalledProcessError):
                render()
            self.assertEqual((path / ".env.secrets").read_text(), conflicting)

    def test_compose_injects_credentials(self):
        source = (VPS / "docker-compose.prod.yml").read_text()
        keys = set(re.findall(r"\$\{([A-Z][A-Z0-9_]*):\?", source))
        values = {key: hashlib.sha256(key.encode()).hexdigest() for key in keys | REPORT_KEYS}
        values.update(
            IMAGE_REGISTRY="example.invalid/test",
            PUBLIC_GATEWAY_URL="https://example.invalid",
        )
        with tempfile.TemporaryDirectory() as directory:
            env_file = Path(directory) / "test.env"
            env_file.write_text("\n".join(f"{key}={value}" for key, value in values.items()))
            result = subprocess.run(
                [
                    "docker",
                    "compose",
                    "--env-file",
                    str(env_file),
                    "-f",
                    str(VPS / "docker-compose.prod.yml"),
                    "config",
                    "--format",
                    "json",
                ],
                env={"PATH": os.environ["PATH"], "HOME": os.environ["HOME"]},
                cwd=directory,
                text=True,
                capture_output=True,
                check=True,
            )
        services = json.loads(result.stdout)["services"]
        for key in REPORT_KEYS:
            recipients = {
                name: svc["environment"][key] for name, svc in services.items() if key in svc.get("environment", {})
            }
            self.assertEqual(recipients, {"runtime": values[key]})
        with self.subTest(service="storage"):
            self.assertEqual(
                services["storage"]["environment"].get("STORAGE_SIGNING_KEY"),
                values.get("STORAGE_SIGNING_KEY", "missing-signing-key"),
            )
        with self.subTest(service="knowledge"):
            environment = services["knowledge"]["environment"]
            self.assertEqual(environment["AI_GATEWAY_RPC_TARGET"], "ai-gateway:9017")
            self.assertEqual(environment["STORAGE_RPC_TARGET"], "storage:9013")
        with self.subTest(service="gateway"):
            self.assertEqual(
                services["gateway"]["environment"]["INTERNAL_API_TOKEN"],
                values["GATEWAY_INTERNAL_API_TOKEN"],
            )
            self.assertEqual(
                json.loads(services["ai-gateway"]["environment"]["INTERNAL_SERVICE_TOKENS"])["gateway"],
                values["GATEWAY_INTERNAL_API_TOKEN"],
            )
        with self.subTest(service="tools"):
            tools = services["tools"]["environment"]
            self.assertEqual(tools["STORAGE_RPC_TARGET"], "storage:9013")
            self.assertEqual(tools["POSTGRES_USER"], "tools")
            self.assertEqual(tools["POSTGRES_DATABASE"], "tools")
            self.assertEqual(
                json.loads(tools["INTERNAL_SERVICE_TOKENS"]),
                {"gateway": values["GATEWAY_INTERNAL_API_TOKEN"], "runtime": values["RUNTIME_INTERNAL_API_TOKEN"]},
            )
            self.assertEqual(services["workflow-db-init"]["image"], services["tools"]["image"])
            self.assertNotIn("WORKFLOW_POSTGRES_URL", services["runtime"]["environment"])
            for receiver in ("ai-gateway", "storage"):
                credentials = json.loads(services[receiver]["environment"]["INTERNAL_SERVICE_TOKENS"])
                self.assertEqual(credentials["tools"], tools["INTERNAL_API_TOKEN"])
        for service in ("canvas", "knowledge"):
            with self.subTest(service=service):
                self.assertEqual(
                    json.loads(services[service]["environment"]["INTERNAL_SERVICE_TOKENS"]),
                    {"runtime": values["RUNTIME_INTERNAL_API_TOKEN"]},
                )
        for service in ("chat", "knowledge", "canvas"):
            self.assertEqual(
                services[service]["environment"]["KNOWLEDGE_MCP_GRANT_KEY"], values["KNOWLEDGE_MCP_GRANT_KEY"]
            )
        self.assertEqual(services["canvas"]["environment"]["CANVAS_MCP_GRANT_KEY"], values["CANVAS_MCP_GRANT_KEY"])
        for service in ("admin", "runtime", "knowledge", "chat", "canvas-worker"):
            self.assertNotIn("CANVAS_MCP_GRANT_KEY", services[service]["environment"])
        for service in ("admin", "runtime", "canvas-worker"):
            self.assertNotIn("KNOWLEDGE_MCP_GRANT_KEY", services[service]["environment"])
        with self.subTest(service="ai-gateway-bootstrap"):
            seed = services["ai-gateway-bootstrap"]
            self.assertEqual(seed["entrypoint"], ["/seed"])
            self.assertEqual(seed["environment"]["PGUSER"], "ai_gateway")
            self.assertEqual(seed["environment"]["PGPASSWORD"], values["AI_GATEWAY_POSTGRES_PASSWORD"])
            self.assertEqual(seed["environment"]["ARK_API_KEY"], values["ARK_API_KEY"])
            self.assertEqual(seed["environment"]["AI_GATEWAY_SECRET_KEY"], values["AI_GATEWAY_SECRET_KEY"])
            self.assertEqual(
                services["ai-gateway"]["depends_on"]["ai-gateway-bootstrap"]["condition"],
                "service_completed_successfully",
            )

    def test_k8s_secret_templates(self):
        base = ROOT / "infra/k8s/base"
        runtime = yaml.safe_load((base / "runtime/secret.yaml").read_text())["stringData"]
        sandbox = yaml.safe_load((base / "runtime/sandbox-secret.yaml").read_text())["stringData"]
        for key in REPORT_KEYS:
            self.assertEqual(runtime.get(key), "")
            self.assertNotIn(key, sandbox)
        storage = yaml.safe_load((base / "storage/secret.yaml").read_text())["stringData"]
        gateway = yaml.safe_load((base / "gateway/secret.yaml").read_text())["stringData"]
        ai_gateway = yaml.safe_load((base / "ai-gateway/secret.yaml").read_text())["stringData"]
        knowledge = yaml.safe_load((base / "knowledge/secret.yaml").read_text())["stringData"]
        with self.subTest(service="tools"):
            tools = yaml.safe_load((base / "tools/secret.yaml").read_text())["stringData"]
            self.assertEqual(
                json.loads(tools["INTERNAL_SERVICE_TOKENS"]),
                {"gateway": gateway["INTERNAL_API_TOKEN"], "runtime": "REPLACE_RUNTIME_TOKEN"},
            )
            for receiver in (ai_gateway, storage):
                self.assertEqual(json.loads(receiver["INTERNAL_SERVICE_TOKENS"])["tools"], tools["INTERNAL_API_TOKEN"])
        with self.subTest(service="storage"):
            self.assertIn("STORAGE_SIGNING_KEY", storage)
            self.assertEqual(
                set(json.loads(storage["INTERNAL_SERVICE_TOKENS"])),
                {"admin", "canvas", "knowledge", "runtime", "tools"},
            )
        with self.subTest(service="gateway"):
            self.assertEqual(gateway["INTERNAL_API_TOKEN"], "REPLACE_GATEWAY_TOKEN")
        with self.subTest(service="knowledge"):
            self.assertEqual(json.loads(knowledge["INTERNAL_SERVICE_TOKENS"]), {"runtime": "REPLACE_RUNTIME_TOKEN"})
            self.assertEqual(knowledge["INTERNAL_API_TOKEN"], "REPLACE_KNOWLEDGE_TOKEN")
        with self.subTest(service="ai-gateway"):
            self.assertIn("AI_GATEWAY_SECRET_KEY", ai_gateway)
            self.assertEqual(
                set(json.loads(ai_gateway["INTERNAL_SERVICE_TOKENS"])),
                {"admin", "canvas", "chat", "gateway", "knowledge", "tools"},
            )


if __name__ == "__main__":
    unittest.main()
