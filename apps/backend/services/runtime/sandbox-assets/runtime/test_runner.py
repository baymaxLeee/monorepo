# The Node service runs these standard-library tests without a Python package install.
# ruff: noqa: PT009, PT027
import base64
import os
import pathlib
import shutil
import signal
import socket
import tempfile
import threading
import time
import unittest
from contextlib import ExitStack
from unittest import mock

from runner import (
    SCMP_CMP_EQ,
    SCMP_CMP_NE,
    CommandEgressBroker,
    Output,
    Process,
    Runtime,
    bwrap_argv,
    command_seccomp_rules,
    parse_egress_gateway,
    parse_proxy_target,
    plugin_cli_dirs,
    reset_directory,
    safe_open,
    safe_unlink,
    workspace_files,
)


class RuntimeTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(mock.patch("runner.PLAN_NODE", shutil.which("node")))
        self.temp = tempfile.TemporaryDirectory()
        self.scratch = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self.temp.name).resolve()
        self.temp_root = pathlib.Path(self.scratch.name)
        self.runtime = Runtime(
            self.root,
            uid=os.getuid(),
            gid=os.getgid(),
            output_limit=128,
            workspace_edit_wait=0,
            temp_root=self.temp_root,
        )
        self.scope = {
            "session_id": "session",
            "run_id": "first",
            "attempt_epoch": "1",
            "workspace_generation": "1",
        }
        self.request({"op": "bind_scope", "scope": self.scope, "expires_at": int(time.time() * 1000) + 60_000})
        self.sandbox = {
            "attempt": 1,
            "launch": {"type": "none"},
            "process": {"process_id": 1, "entry_id": "runner-test"},
        }

    def tearDown(self):
        self.runtime.close()
        self.temp.cleanup()
        self.scratch.cleanup()

    def start(self, command, **kw):
        return self.request(
            {
                "op": "start",
                "request_id": str(time.time_ns()),
                "command": ["/bin/bash", "-c", command],
                "yield_time_ms": 1000,
                "sandbox": self.sandbox,
                **kw,
            }
        )

    def request(self, request):
        if request["op"] not in {"health", "bind_scope"} and "scope" not in request:
            request = {**request, "scope": self.runtime.scope or self.scope}
        return self.runtime.request(request)

    def test_exit_output_and_shared_files(self):
        result = self.start("printf hello > notes; printf error >&2; exit 7")
        self.assertEqual(result["termination"], {"type": "exit", "exit_code": 7})
        self.assertEqual(result["stderr"], "error")
        self.assertEqual(self.start("cat notes")["stdout"], "hello")

    def test_delegated_attempt_shares_files_and_releases_only_its_own_processes(self):
        member = {**self.scope, "session_id": "child", "run_id": "child-turn", "environment": self.scope}
        self.start("printf parent > notes")
        self.request({"op": "bind_scope", "scope": member, "expires_at": int(time.time() * 1000) + 60000})
        result = self.start("cat notes; printf child >> notes", scope=member)
        self.assertEqual(result["stdout"], "parent")
        self.assertEqual(self.start("cat notes")["stdout"], "parentchild")
        with self.assertRaisesRegex(ValueError, "unknown process"):
            self.request({"op": "poll", "session_id": result["session_id"]})
        parent_process = self.start("sleep 30", yield_time_ms=0)
        child_process = self.start("sleep 30", scope=member, yield_time_ms=0)
        self.request({"op": "destroy_scope", "scope": member})
        self.assertIsNotNone(self.runtime.processes[child_process["session_id"]].termination)
        self.assertIsNone(self.request({"op": "poll", "session_id": parent_process["session_id"]})["termination"])
        cancelled = self.request({"op": "cancel", "session_id": parent_process["session_id"]})
        self.assertIsNotNone(cancelled["termination"])
        with self.assertRaisesRegex(ValueError, "superseded"):
            self.start("true", scope=member)
        self.assertEqual(self.start("cat notes")["stdout"], "parentchild")

    def test_workspace_editor_reads_only_its_own_snapshot(self):
        member = {**self.scope, "session_id": "child", "run_id": "child-turn", "environment": self.scope}
        self.request({"op": "bind_scope", "scope": member, "expires_at": int(time.time() * 1000) + 60000})
        self.request({"op": "begin_workspace_edit", "token": "owner"})
        read = {"op": "begin_file_read", "token": "read", "workspace_edit": "owner"}
        with self.assertRaisesRegex(ValueError, "workspace edit"):
            self.request({**read, "scope": member})
        with self.assertRaisesRegex(ValueError, "workspace edit"):
            self.request({**read, "workspace_edit": "stale"})
        self.request(read)
        self.request({"op": "end_file_read", "token": "read"})
        self.request({"op": "end_workspace_edit", "token": "owner"})
        with self.assertRaisesRegex(ValueError, "workspace edit"):
            self.request(read)

    def test_owner_process_shutdown_allows_existing_and_late_delegates(self):
        member = {**self.scope, "session_id": "child", "run_id": "child-turn", "environment": self.scope}
        late = {**member, "session_id": "late"}
        expires = int(time.time() * 1000) + 60000
        self.request({"op": "bind_scope", "scope": member, "expires_at": expires})
        parent = self.start("sleep 30", yield_time_ms=0)
        child = self.start("sleep 30", scope=member, yield_time_ms=0)
        self.request({"op": "terminate_all_processes"})
        self.assertIsNotNone(self.runtime.processes[parent["session_id"]].termination)
        self.assertIsNone(self.runtime.processes[child["session_id"]].termination)
        with self.assertRaisesRegex(ValueError, "superseded"):
            self.start("true")
        with self.assertRaisesRegex(ValueError, "superseded"):
            self.request({"op": "begin_workspace_edit", "token": "stale"})
        self.request({"op": "bind_scope", "scope": late, "expires_at": expires})
        self.assertEqual(self.start("printf worker", scope=late)["stdout"], "worker")
        self.request({"op": "destroy_scope", "scope": member})
        self.request({"op": "destroy_scope", "scope": late})
        self.request({"op": "snapshot"})
        self.request({"op": "retain_scope"})

    def test_rejects_commands_without_an_explicit_sandbox_attempt(self):
        with self.assertRaisesRegex(ValueError, "sandbox attempt is required"):
            self.request({"op": "start", "request_id": "missing", "command": ["/bin/bash", "-c", "true"]})

    def test_bubblewrap_profile_uses_read_only_root_and_specific_mounts(self):
        temporary = str(pathlib.Path("/tmp").resolve())
        sources = self.root / "sources"
        sources.mkdir(exist_ok=True)
        request = {
            "command": ["/bin/bash", "-c", "true"],
            "workdir": str(self.root),
            "sandbox": {
                "attempt": 1,
                "launch": {
                    "type": "linux-seccomp",
                    "file_system": {
                        "root": "read",
                        "entries": [
                            {"path": temporary, "access": "write"},
                            {"path": str(self.root), "access": "write"},
                            {"path": str(sources), "access": "read"},
                        ],
                    },
                    "network": {"type": "managed", "environment_id": "test", "endpoints": []},
                },
            },
        }
        with mock.patch("pathlib.Path.is_file", return_value=True):
            argv = bwrap_argv(
                request, self.root, os.getuid(), os.getgid(), 32, self.runtime.targets, self.enterContext(ExitStack())
            )
        mounts = [argv[index : index + 3] for index in range(len(argv) - 2)]
        self.assertEqual(mounts.count(["--ro-bind", "/", "/"]), 1)
        self.assertIn(["--bind", temporary, temporary], mounts)
        self.assertIn(
            ["--bind", str(self.root), str(self.root)],
            mounts,
        )
        self.assertIn(
            ["--ro-bind", str(sources), str(sources)],
            mounts,
        )
        self.assertNotIn("--unshare-net", argv)

    def test_bubblewrap_installs_root_write_before_fixed_and_denied_mounts(self):
        denied = self.root / "secret"
        denied.write_text("secret")
        request = {
            "command": ["/bin/bash", "-c", "true"],
            "workdir": str(self.root),
            "sandbox": {
                "attempt": 2,
                "launch": {
                    "type": "linux-seccomp",
                    "file_system": {
                        "root": "write",
                        "entries": [
                            {"path": str(denied), "access": "deny"},
                        ],
                    },
                    "network": {"type": "public", "environment_id": "test"},
                },
            },
        }
        with mock.patch("pathlib.Path.is_file", return_value=True):
            argv = bwrap_argv(
                request, self.root, os.getuid(), os.getgid(), 32, self.runtime.targets, self.enterContext(ExitStack())
            )
        mounts = [argv[index : index + 3] for index in range(len(argv) - 2)]
        root_index = mounts.index(["--bind", "/", "/"])
        tmp_index = argv.index("--dev")
        deny_index = mounts.index(["--ro-bind", "/dev/null", str(denied)])
        self.assertLess(root_index, tmp_index)
        self.assertLess(tmp_index, deny_index)
        self.assertNotIn(["--ro-bind", "/", "/"], mounts)

    def test_bubblewrap_rejects_writable_mounts_through_mutable_links(self):
        alias = self.root / "alias"
        alias.symlink_to(self.temp_root, target_is_directory=True)
        for path in [alias, alias / "new"]:
            request = {
                "command": ["true"],
                "sandbox": {
                    "launch": {
                        "type": "linux-seccomp",
                        "file_system": {"root": "read", "entries": [{"path": str(path), "access": "write"}]},
                        "network": None,
                    },
                },
            }
            with (
                self.subTest(path=path),
                mock.patch("pathlib.Path.is_file", return_value=True),
                self.assertRaisesRegex(RuntimeError, "symlink"),
            ):
                bwrap_argv(
                    request,
                    self.root,
                    os.getuid(),
                    os.getgid(),
                    32,
                    self.runtime.targets,
                    self.enterContext(ExitStack()),
                )

    def test_bubblewrap_rejects_a_missing_denied_path(self):
        request = {
            "command": ["/bin/bash", "-c", "true"],
            "workdir": str(self.root),
            "sandbox": {
                "attempt": 1,
                "launch": {
                    "type": "linux-seccomp",
                    "file_system": {
                        "root": "read",
                        "entries": [
                            {"path": str(self.root), "access": "write"},
                            {"path": str(self.root / "missing-secret"), "access": "deny"},
                        ],
                    },
                    "network": {"type": "managed", "environment_id": "test", "endpoints": []},
                },
            },
        }
        with (
            mock.patch("pathlib.Path.is_file", return_value=True),
            self.assertRaisesRegex(RuntimeError, "denied sandbox path does not exist"),
        ):
            bwrap_argv(
                request, self.root, os.getuid(), os.getgid(), 32, self.runtime.targets, self.enterContext(ExitStack())
            )

    def test_synthetic_metadata_mounts_outlive_concurrent_launches_and_preserve_existing_directories(self):
        missing = self.root / ".agents"
        existing = self.root / ".git"
        existing.mkdir()
        with ExitStack() as last:
            with ExitStack() as first:
                self.runtime.targets.acquire(missing, first)
                self.runtime.targets.acquire(existing, first)
                self.runtime.targets.acquire(missing, last)
            self.assertTrue(missing.is_dir())
        self.assertFalse(missing.exists())
        self.assertTrue(existing.is_dir())

    def test_command_seccomp_rules_keep_proxy_on_ip_and_socketpairs_on_unix(self):
        proxy_rule_list = command_seccomp_rules("proxy")
        proxy_rules = dict(proxy_rule_list)
        socket_denials = [conditions for name, conditions in proxy_rule_list if name == "socket"]
        self.assertIn(((0, SCMP_CMP_EQ, socket.AF_UNIX),), socket_denials)
        self.assertNotIn(((0, SCMP_CMP_EQ, socket.AF_INET),), socket_denials)
        self.assertNotIn(((0, SCMP_CMP_EQ, socket.AF_INET6),), socket_denials)
        self.assertEqual(proxy_rules["socketpair"], ((0, SCMP_CMP_NE, socket.AF_UNIX),))
        for syscall in ("ptrace", "process_vm_readv", "request_key", "io_uring_setup"):
            self.assertIn(syscall, proxy_rules)

    def test_plugin_cli_selection_never_falls_back_to_an_unpinned_command(self):
        self.assertEqual(plugin_cli_dirs(None), [])
        for invalid in ("../../bin/sh", "sh@1.0.0:/bin", "sh@latest", "sh@1.0.0/../../sh"):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                plugin_cli_dirs(invalid)
        with self.assertRaisesRegex(ValueError, "plugin CLI unavailable"):
            plugin_cli_dirs("sh@0.0.0")

    def test_browser_uses_private_socket_mounts_and_rejects_environment_overrides(self):
        request = {
            "command": ["/opt/sandbox/browser"],
            "workdir": str(self.root),
            "sandbox": {
                "launch": {
                    "type": "linux-seccomp",
                    "file_system": {"root": "read", "entries": []},
                    "network": {"type": "public", "environment_id": "test"},
                }
            },
        }

        def launch():
            with mock.patch("pathlib.Path.is_file", return_value=True):
                return bwrap_argv(
                    request,
                    self.root,
                    os.getuid(),
                    os.getgid(),
                    32,
                    self.runtime.targets,
                    self.enterContext(ExitStack()),
                )

        argv = launch()
        self.assertEqual(argv[-2:], ["browser", "/opt/sandbox/browser"])
        self.assertIn(["--tmpfs", "/run", "--tmpfs", "/tmp"], [argv[i : i + 4] for i in range(len(argv))])
        self.assertNotIn(("socket", ((0, SCMP_CMP_EQ, socket.AF_UNIX),)), command_seccomp_rules("browser"))
        mounts = request["sandbox"]["launch"]["file_system"]["entries"]
        mounts.append({"path": "/workspace/work", "access": "write"})
        with self.assertRaisesRegex(RuntimeError, "invalid browser launch"):
            launch()
        mounts.clear()
        request["env"] = {"AGENT_BROWSER_EXECUTABLE_PATH": "/workspace/other"}
        with self.assertRaisesRegex(RuntimeError, "invalid browser launch"):
            launch()
        request["command"] = ["/bin/bash", "-c", "/opt/sandbox/browser"]
        self.assertIn("proxy", launch())

    def test_session_browser_is_frozen_and_rekeyed_only_on_clean_owner_release(self):
        self.enterContext(
            mock.patch.dict(
                os.environ,
                SANDBOX_EGRESS_GATEWAY="unix:///missing/proxy.sock",
                SANDBOX_EGRESS_AUTH_SECRET="test-sandbox-egress-auth-secret-0001",
            )
        )
        # Echo bytes in place of Chromium. Exercise the real process table, pipes and broker.
        self.enterContext(mock.patch("runner.bwrap_argv", return_value=["/bin/cat"]))
        freeze = self.enterContext(mock.patch("runner.signal_session_browser"))
        launch = {
            "type": "linux-seccomp",
            "file_system": {"root": "read", "entries": []},
            "network": {"type": "public", "environment_id": "cloud"},
        }
        start = {
            "op": "start",
            "request_id": "browser",
            "command": ["/opt/sandbox/browser", "--session"],
            "binary_io": True,
            "pipe_stdin": True,
            "sandbox": {**self.sandbox, "launch": launch},
        }
        first = self.request(start)["session_id"]
        process = self.runtime.processes[first]
        deadline = process.browser_deadline
        self.assertEqual(self.request(start)["session_id"], first)
        with self.assertRaisesRegex(ValueError, "unavailable"):
            self.request({**start, "request_id": "overlap"})
        write = {
            "op": "write",
            "session_id": first,
            "request_id": "input",
            "yield_time_ms": 1000,
            "stdin_base64": base64.b64encode(b"old").decode(),
        }
        self.assertEqual(self.request(write)["stdout"], write["stdin_base64"])
        release = {"op": "write", "session_id": first, "request_id": "release", "close_stdin": True}
        for _ in range(2):
            self.assertEqual(self.request(release)["termination"], {"type": "exit", "exit_code": 0})
        freeze.assert_called_once_with(signal.SIGSTOP)
        with self.assertRaisesRegex(ValueError, "exited"):
            self.request({**write, "request_id": "late"})
        self.assertTrue(process.egress_broker.paused)
        with socket.create_connection(process.egress_broker.server.server_address, timeout=1) as connection:
            self.assertEqual(connection.recv(1), b"")
        self.request({"op": "terminate_all_processes"})
        self.request({"op": "snapshot"})
        self.request({"op": "retain_scope"})
        new = {**self.scope, "workspace_generation": "2", "run_id": "second"}
        bind = {"op": "bind_scope", "expires_at": int(time.time() * 1000) + 60_000}
        with self.assertRaisesRegex(ValueError, "another session"):
            self.request({**bind, "scope": {**new, "session_id": "other"}})
        self.request({**bind, "scope": new})
        member = {**new, "session_id": "child", "environment": new}
        self.request({**bind, "scope": member})
        with self.assertRaisesRegex(ValueError, "invalid session browser launch"):
            self.request({**start, "scope": member})
        with self.assertRaisesRegex(ValueError, "launch changed"):
            self.request({**start, "env": {"EXTRA": "unsafe"}})
        self.assertTrue(process.egress_broker.paused)
        resumed = self.request(start)
        second = resumed["session_id"]
        self.assertNotEqual(first, second)
        self.assertIs(process, self.runtime.processes[second])
        self.assertEqual(resumed["stdout_offset"], 0)
        freeze.assert_called_with(signal.SIGCONT)
        self.assertFalse(process.egress_broker.paused)
        deadline.function()
        renewed = process.browser_deadline
        self.request({**bind, "scope": new, "expires_at": bind["expires_at"] + 1000})
        renewed.function()
        with self.assertRaisesRegex(ValueError, "superseded"):
            self.request({**write, "scope": self.scope})
        with self.assertRaisesRegex(ValueError, "unknown process"):
            self.request(write)
        payload = base64.b64encode(b"new").decode()
        self.assertEqual(self.request({**write, "session_id": second, "stdin_base64": payload})["stdout"], payload)
        process.browser_deadline.function()
        process.waiter.join(timeout=3)
        self.assertIsNotNone(process.termination)
        self.assertFalse(process.parked)

    def test_binary_pages_return_contiguous_output_and_report_actual_loss(self):
        output = Output(7)
        output.append(b"abcdefgh")
        first, cursor, truncated = output.read(0, True, 4)
        self.assertTrue(truncated)
        second, end, truncated = output.read(cursor, True, 4)
        self.assertEqual(end, 8)
        self.assertFalse(truncated)
        self.assertEqual(base64.b64decode(first) + base64.b64decode(second), b"bcdefgh")

    def test_managed_network_uses_only_the_command_broker(self):
        restricted_rules = dict(command_seccomp_rules("restricted"))
        self.assertEqual(restricted_rules["socket"], ((0, SCMP_CMP_NE, socket.AF_UNIX),))
        self.assertIn("connect", restricted_rules)

        self.assertEqual(parse_egress_gateway("unix:///run/egress/proxy.sock"), ("unix", "/run/egress/proxy.sock"))
        self.assertEqual(parse_egress_gateway("http://sandbox-proxy:3128"), ("tcp", ("sandbox-proxy", 3128)))
        with self.assertRaisesRegex(ValueError, "invalid sandbox egress gateway"):
            parse_egress_gateway("https://sandbox-proxy:3128")

    def test_command_broker_denial_revokes_the_command_scope(self):
        revoked = threading.Event()
        broker = CommandEgressBroker(
            "unix:///missing/proxy.sock",
            "test-sandbox-egress-auth-secret-0001",
            {"type": "managed", "environment_id": "test", "endpoints": []},
            revoked.set,
        )
        try:
            with socket.create_connection(broker.server.server_address, timeout=1) as client:
                client.sendall(b"GET http://example.com/ HTTP/1.1\r\nHost: example.com\r\n\r\n")
                challenge = client.recv(4096)
                self.assertIn(b"407 Proxy Authentication Required", challenge)
                self.assertIn(b"Proxy-Authenticate: Basic", challenge)
            self.assertFalse(revoked.wait(0.05))
            self.assertIsNone(broker.violation)

            credential = base64.b64encode(f"sandbox:{broker.token}".encode()).decode()
            with socket.create_connection(broker.server.server_address, timeout=1) as client:
                client.sendall(
                    f"GET http://example.com/ HTTP/1.1\r\n"
                    f"Host: example.com\r\n"
                    f"Proxy-Authorization: Basic {credential}\r\n\r\n".encode()
                )
                self.assertIn(b"403 Forbidden", client.recv(4096))
            self.assertTrue(revoked.wait(1))
            self.assertEqual(
                broker.violation,
                {
                    "type": "network",
                    "environment_id": "test",
                    "host": "example.com",
                    "port": 80,
                    "protocol": "http",
                },
            )
        finally:
            broker.close()

    def test_proxy_uses_the_requested_port_and_defaults_only_when_omitted(self):
        self.assertEqual(parse_proxy_target("GET", "http://example.com/"), ("example.com", 80, "http"))
        self.assertEqual(parse_proxy_target("GET", "http://example.com:1/"), ("example.com", 1, "http"))
        self.assertEqual(parse_proxy_target("CONNECT", "example.com:65535"), ("example.com", 65535, "https"))

    def test_invalid_proxy_targets_never_fall_back_to_a_default_or_request_approval(self):
        review = mock.Mock(return_value=False)
        broker = CommandEgressBroker(
            "unix:///missing/proxy.sock",
            "test-sandbox-egress-auth-secret-0001",
            {"type": "managed", "environment_id": "test", "endpoints": []},
            mock.Mock(),
            review,
        )
        self.addCleanup(broker.close)
        credential = base64.b64encode(f"sandbox:{broker.token}".encode()).decode()
        for request in (
            "GET http://example.com:0/",
            "GET http://example.com:65536/",
            "GET ftp://example.com:8080/",
            "CONNECT example.com",
            "CONNECT example.com:0",
            "CONNECT example.com:65536",
        ):
            with (
                self.subTest(request=request),
                socket.create_connection(broker.server.server_address, timeout=1) as client,
            ):
                client.sendall(
                    f"{request} HTTP/1.1\r\nHost: example.com\r\nProxy-Authorization: Basic {credential}\r\n\r\n".encode()
                )
                self.assertIn(b"400 Bad Request", client.recv(4096))
        review.assert_not_called()
        self.assertIsNone(broker.violation)

    def test_exact_endpoint_network_review_is_one_atomic_single_flight(self):
        process = object.__new__(Process)
        process.condition = threading.Condition()
        process.network_review = None
        process.network_answer = None
        process.network_review_key = None
        process.network_review_waiters = 0
        sockets = [socket.socketpair() for _ in range(2)]
        results = []
        errors = []

        def review(connection):
            try:
                results.append(process.review_connection(connection, "environment", "example.com", 443, "https"))
            except Exception as error:  # pragma: no cover - asserted below
                errors.append(error)

        threads = [threading.Thread(target=review, args=(pair[0],), daemon=True) for pair in sockets]
        try:
            for thread in threads:
                thread.start()
            with process.condition:
                joined = process.condition.wait_for(
                    lambda: process.network_review is not None and process.network_review_waiters == 2,
                    timeout=1,
                )
                self.assertTrue(joined, "concurrent exact-endpoint sockets did not join one pending review")
                review_id = process.network_review["id"]
                process.network_answer = True
                process.condition.notify_all()
            for thread in threads:
                thread.join(1)
            self.assertFalse(any(thread.is_alive() for thread in threads))
            self.assertEqual(results, [True, True])
            self.assertEqual(errors, [])
            self.assertIsNone(process.network_review)
            self.assertIsNotNone(review_id)
        finally:
            for pair in sockets:
                for endpoint in pair:
                    endpoint.close()

    def test_live_process_stdin_and_offsets(self):
        first = self.start("read line; printf '%s' \"$line\"", yield_time_ms=0)
        self.assertIsNone(first["termination"])
        result = self.request(
            {
                "op": "write",
                "session_id": first["session_id"],
                "request_id": "input1",
                "chars": "world\n",
                "yield_time_ms": 1000,
            }
        )
        self.assertEqual(result["stdout"], "world")
        replay = self.request(
            {"op": "poll", "session_id": first["session_id"], "stdout_offset": result["stdout_offset"]}
        )
        self.assertEqual(replay["stdout"], "")

    def test_binary_pipe_preserves_bytes_and_eof_with_idempotent_input(self):
        child = self.start("cat", binary_io=True, pipe_stdin=True, yield_time_ms=0)
        write = {
            "op": "write",
            "session_id": child["session_id"],
            "request_id": "binary",
            "stdin_base64": base64.b64encode(b"\x03\xff\x00").decode(),
        }
        self.request(write)
        self.request(write)
        eof = {
            "op": "write",
            "session_id": child["session_id"],
            "request_id": "eof",
            "close_stdin": True,
            "yield_time_ms": 1000,
        }
        result = self.request(eof)
        self.assertEqual(result["termination"], {"type": "exit", "exit_code": 0})
        self.assertEqual(base64.b64decode(result["stdout"]), b"\x03\xff\x00")
        self.assertEqual(self.request(eof)["stdout"], result["stdout"])

    def test_failed_stdin_write_cannot_replay_as_success(self):
        child = self.start("cat", pipe_stdin=True, binary_io=True, yield_time_ms=0)
        request = {
            "op": "write",
            "session_id": child["session_id"],
            "request_id": "partial",
            "stdin_base64": base64.b64encode(b"abc").decode(),
        }
        process = self.runtime.processes[child["session_id"]]
        with mock.patch("os.write", side_effect=[1, BrokenPipeError("pipe closed")]) as write:
            with self.assertRaises(BrokenPipeError):
                process.write(request)
            with self.assertRaisesRegex(ValueError, "previous stdin write failed"):
                process.write(request)
            self.assertEqual(write.call_count, 2)

    def test_timeout_keeps_partial_output_and_kills_background(self):
        result = self.start("printf before; sleep 10 & wait", timeout_ms=100)
        self.assertEqual(result["termination"]["type"], "timeout")
        self.assertEqual(result["stdout"], "before")

    def test_omitted_timeout_waits_for_process_completion(self):
        self.runtime.max_timeout = 10
        result = self.start("sleep 0.05; printf done")
        self.assertEqual(result["termination"], {"type": "exit", "exit_code": 0})
        self.assertEqual(result["stdout"], "done")

    def test_output_is_bounded_at_collection(self):
        result = self.start("python3 -c 'import sys; sys.stdout.write(\"x\" * 10000)'", retain_output=True)
        self.assertLessEqual(len(result["stdout"].encode()), 128)
        self.assertTrue(result["truncated"])
        self.assertTrue(result["stdout_truncated"])
        self.assertFalse(result["stderr_truncated"])
        retained = pathlib.Path(result["retained_output_path"])
        self.assertEqual(retained.read_bytes(), b"x" * 10000)

    def test_retained_output_failure_kills_the_command_and_never_publishes_an_incomplete_reference(self):
        first = self.start("sleep 0.1; printf complete", retain_output=True, yield_time_ms=0)
        process = self.runtime.processes[first["session_id"]]
        process.retained_output.close()
        process.retained_output = mock.Mock()
        process.retained_output.write.side_effect = OSError("disk full")

        result = self.request({"op": "poll", "session_id": first["session_id"], "yield_time_ms": 1000})

        self.assertEqual(result["termination"]["type"], "start-error")
        self.assertIn("failed to retain complete command output", result["termination"]["message"])
        self.assertNotIn("retained_output_path", result)

    def test_exited_sessions_make_room_and_evicted_start_never_reexecutes(self):
        self.runtime.max_processes = 2
        first = self.start("echo first >> calls", request_id="first")
        active = self.start("sleep 10", yield_time_ms=0)
        last = self.start("printf next")
        self.assertEqual(last["stdout"], "next")
        with self.assertRaisesRegex(ValueError, "expired"):
            self.start("echo first >> calls", request_id="first")
        self.assertEqual((self.root / "calls").read_text(), "first\n")
        self.assertNotIn(first["session_id"], self.runtime.processes)
        self.assertIn(active["session_id"], self.runtime.processes)

    def test_command_deduplication_and_conflict(self):
        request = {
            "op": "start",
            "request_id": "once",
            "command": ["/bin/bash", "-c", "echo x >> count"],
            "yield_time_ms": 1000,
            "sandbox": self.sandbox,
        }
        self.request(request)
        self.request(request)
        self.assertEqual((self.root / "count").read_text(), "x\n")
        with self.assertRaises(ValueError):
            self.request({**request, "command": ["/bin/bash", "-c", "echo y >> count"]})

    def test_completed_command_retry_survives_workspace_edit_and_close(self):
        request = {
            "op": "start",
            "request_id": "once",
            "command": ["/bin/bash", "-c", "echo x >> count"],
            "yield_time_ms": 1000,
            "sandbox": self.sandbox,
        }
        first = self.request(request)
        self.request({"op": "begin_workspace_edit", "token": "edit"})
        self.assertEqual(self.request(request)["session_id"], first["session_id"])
        self.request({"op": "end_workspace_edit", "token": "edit"})
        self.runtime.close()
        self.assertEqual(self.request(request)["session_id"], first["session_id"])
        with self.assertRaisesRegex(ValueError, "different input"):
            self.request({**request, "command": ["/bin/bash", "-c", "echo y >> count"]})
        self.assertEqual((self.root / "count").read_text(), "x\n")

    def test_file_transfer_rejects_escape_symlink_and_fifo(self):
        (self.root / "escape").symlink_to("/etc/passwd")
        os.mkfifo(self.root / "pipe")
        for name in ["../outside", "/etc/passwd", "escape", "pipe"]:
            with self.subTest(name=name), self.assertRaises((ValueError, OSError)):
                safe_open(self.root, name, write=False)

    def test_safe_unlink_requires_the_exact_current_content(self):
        target = self.root / "notes.txt"
        target.write_text("first")
        with self.assertRaisesRegex(ValueError, "file changed"):
            safe_unlink(self.root, "notes.txt", "0" * 64)
        self.assertTrue(target.exists())
        safe_unlink(self.root, "notes.txt", "a7937b64b8caa58f03721bb6bacf5c78cb235febe0e70b1b84cd99541461a08e")
        self.assertFalse(target.exists())

    def test_teardown_stops_pending_process(self):
        first = self.start("sleep 30", yield_time_ms=0)
        self.runtime.close()
        result = self.request({"op": "poll", "session_id": first["session_id"]})
        self.assertIsNotNone(result["termination"])

    def test_workspace_edit_fences_processes_and_is_idempotent(self):
        token = "edit-1"
        self.assertEqual(self.request({"op": "begin_workspace_edit", "token": token}), {"token": token})
        self.assertEqual(self.request({"op": "begin_workspace_edit", "token": token}), {"token": token})
        with self.assertRaisesRegex(ValueError, "workspace edit in progress"):
            self.start("true")
        with self.assertRaisesRegex(ValueError, "token mismatch"):
            self.request({"op": "end_workspace_edit", "token": "other"})
        self.assertEqual(self.request({"op": "end_workspace_edit", "token": token}), {"released": True})
        self.assertEqual(self.start("printf resumed")["stdout"], "resumed")

    def test_workspace_edit_rejects_an_active_process(self):
        first = self.start("sleep 30", yield_time_ms=0)
        with self.assertRaisesRegex(ValueError, "active process"):
            self.request({"op": "begin_file_read", "token": "read-1"})
        with self.assertRaisesRegex(ValueError, "active process"):
            self.request({"op": "begin_workspace_edit", "token": "edit-1"})
        self.request({"op": "cancel", "session_id": first["session_id"]})

    def test_only_same_scope_read_only_browser_can_overlap_exclusive_creation(self):
        first = self.start("sleep 30", yield_time_ms=0)
        process = self.runtime.processes[first["session_id"]]
        create = {"op": "begin_workspace_edit", "token": "new", "create_only": True}
        with self.assertRaisesRegex(ValueError, "active process"):
            self.request(create)
        process.browser = True
        with self.assertRaisesRegex(ValueError, "active process"):
            self.request({"op": "begin_workspace_edit", "token": "edit"})
        with (
            mock.patch.object(process, "scope", {**self.scope, "attempt_epoch": "2"}),
            self.assertRaisesRegex(ValueError, "active process"),
        ):
            self.request(create)
        self.assertEqual(self.request(create), {"token": "new"})
        self.request({"op": "end_workspace_edit", "token": "new"})
        self.request({"op": "cancel", "session_id": first["session_id"]})

    def test_workspace_edit_waits_for_an_admitted_process(self):
        runtime = Runtime(self.root, uid=os.getuid(), gid=os.getgid(), output_limit=128, workspace_edit_wait=1)
        try:
            runtime.request({"op": "bind_scope", "scope": self.scope, "expires_at": int(time.time() * 1000) + 60_000})
            runtime.request(
                {
                    "op": "start",
                    "scope": self.scope,
                    "request_id": "short",
                    "command": ["/bin/bash", "-c", "sleep 0.1"],
                    "yield_time_ms": 0,
                    "sandbox": self.sandbox,
                }
            )
            self.assertEqual(
                runtime.request({"op": "begin_workspace_edit", "scope": self.scope, "token": "edit-1"}),
                {"token": "edit-1"},
            )
            runtime.request({"op": "end_workspace_edit", "scope": self.scope, "token": "edit-1"})
        finally:
            runtime.close()

    def test_snapshot_waits_for_workspace_edit_release(self):
        self.request({"op": "begin_workspace_edit", "token": "edit-1"})
        with self.assertRaisesRegex(ValueError, "workspace edit in progress"):
            self.request({"op": "snapshot"})
        self.assertTrue(self.request({"op": "health"})["ready"])
        self.request({"op": "end_workspace_edit", "token": "edit-1"})
        self.assertEqual(self.request({"op": "snapshot"}), {"files": []})

    def test_new_workspace_generation_reopens_finalized_runtime_and_fences_old_scope(self):
        first = {
            "session_id": "session",
            "run_id": "first",
            "attempt_epoch": "1",
            "workspace_generation": "1",
        }
        second = {**first, "run_id": "second", "workspace_generation": "2"}
        now = int(time.time() * 1000)
        self.assertEqual(
            self.request({"op": "bind_scope", "scope": first, "expires_at": now + 60_000}),
            {"bound": True},
        )
        self.assertEqual(self.start("printf kept > notes")["termination"], {"type": "exit", "exit_code": 0})
        self.request({"op": "snapshot"})
        self.request({"op": "retain_scope"})

        self.assertEqual(
            self.request({"op": "bind_scope", "scope": second, "expires_at": now + 60_000}),
            {"bound": True},
        )
        self.assertEqual(self.start("cat notes")["stdout"], "kept")
        with self.assertRaisesRegex(ValueError, "superseded"):
            self.request({"op": "assert_scope", "scope": first})
        with self.assertRaisesRegex(ValueError, "superseded"):
            self.request({"op": "bind_scope", "scope": first, "expires_at": now + 60_000})

    def test_rebind_clears_attempt_local_state_but_keeps_business_files(self):
        first = {
            "session_id": "session",
            "run_id": "first",
            "attempt_epoch": "1",
            "workspace_generation": "1",
        }
        second = {**first, "run_id": "second", "workspace_generation": "2"}
        now = int(time.time() * 1000)
        self.request({"op": "bind_scope", "scope": first, "expires_at": now + 60_000})
        (self.root / "sources" / "old.txt").write_text("old")
        (self.root / ".home" / "old.txt").write_text("old")
        (self.temp_root / "old.txt").write_text("old")
        (self.root / "work.txt").write_text("kept")
        self.request({"op": "snapshot", "scope": first, "allow_expired": True})
        self.request({"op": "retain_scope", "scope": first, "allow_expired": True})

        self.request({"op": "bind_scope", "scope": second, "expires_at": now + 60_000})

        self.assertFalse((self.root / "sources" / "old.txt").exists())
        self.assertFalse((self.root / ".home" / "old.txt").exists())
        self.assertFalse((self.temp_root / "old.txt").exists())
        self.assertEqual((self.root / "work.txt").read_text(), "kept")

    def test_reset_directory_claims_root_ownership_before_clearing_attempt_state(self):
        target = self.temp_root / "attempt-state"
        target.mkdir()
        (target / "cache").write_text("stale")
        ownership = []

        with (
            mock.patch("runner.os.getuid", return_value=0),
            mock.patch("runner.os.getgid", return_value=0),
            mock.patch(
                "runner.os.chown", side_effect=lambda path, uid, gid: ownership.append((pathlib.Path(path), uid, gid))
            ),
        ):
            reset_directory(target, uid=1000, gid=1000)

        self.assertEqual(ownership, [(target, 0, 0), (target, 1000, 1000)])
        self.assertEqual(list(target.iterdir()), [])

    def test_stale_scope_cannot_snapshot_or_destroy_a_rebound_workspace(self):
        first = {
            "session_id": "session",
            "run_id": "first",
            "attempt_epoch": "1",
            "workspace_generation": "1",
        }
        second = {**first, "run_id": "second", "workspace_generation": "2"}
        now = int(time.time() * 1000)
        self.request({"op": "bind_scope", "scope": first, "expires_at": now + 60_000})
        self.request({"op": "snapshot", "scope": first, "allow_expired": True})
        self.request({"op": "retain_scope", "scope": first, "allow_expired": True})
        self.request({"op": "bind_scope", "scope": second, "expires_at": now + 60_000})

        for op in ("snapshot", "destroy_scope"):
            with self.assertRaisesRegex(ValueError, "superseded"):
                self.request({"op": op, "scope": first, "allow_expired": True})

        self.assertEqual(self.start("printf alive")["stdout"], "alive")

    def test_rebind_waits_for_scoped_operations_that_already_passed_the_fence(self):
        first = self.scope
        second = {**first, "run_id": "second", "workspace_generation": "2"}
        now = int(time.time() * 1000)
        self.request({"op": "snapshot", "scope": first, "allow_expired": True})
        self.request({"op": "retain_scope", "scope": first, "allow_expired": True})
        entered = threading.Event()
        release = threading.Event()
        result = []
        original = self.runtime.scoped_request

        def block_after_scope_check(request):
            entered.set()
            release.wait(1)
            return original(request)

        with mock.patch.object(self.runtime, "scoped_request", side_effect=block_after_scope_check):
            thread = threading.Thread(
                target=lambda: result.append(
                    self.request({"op": "assert_scope", "scope": first, "allow_expired": True})
                )
            )
            thread.start()
            self.assertTrue(entered.wait(1))
            with self.assertRaisesRegex(ValueError, "active operation"):
                self.request({"op": "bind_scope", "scope": second, "expires_at": now + 60_000})
            release.set()
            thread.join(1)

        self.assertEqual(result, [{"bound": True}])
        self.assertEqual(
            self.request({"op": "bind_scope", "scope": second, "expires_at": now + 60_000}),
            {"bound": True},
        )

    def test_rebind_does_not_expose_the_new_scope_until_attempt_cleanup_finishes(self):
        first = self.scope
        second = {**first, "run_id": "second", "workspace_generation": "2"}
        now = int(time.time() * 1000)
        self.request({"op": "snapshot", "scope": first, "allow_expired": True})
        self.request({"op": "retain_scope", "scope": first, "allow_expired": True})
        entered = threading.Event()
        release = threading.Event()
        result = []

        def blocked_reset(path, *, uid, gid, mode=None):
            entered.set()
            release.wait(1)
            return reset_directory(path, uid=uid, gid=gid, mode=mode)

        with mock.patch("runner.reset_directory", side_effect=blocked_reset):
            thread = threading.Thread(
                target=lambda: result.append(
                    self.request({"op": "bind_scope", "scope": second, "expires_at": now + 60_000})
                )
            )
            thread.start()
            self.assertTrue(entered.wait(1))
            self.assertEqual(self.runtime.scope, first)
            with self.assertRaisesRegex(ValueError, "superseded"):
                self.request({"op": "assert_scope", "scope": second})
            release.set()
            thread.join(1)

        self.assertEqual(result, [{"bound": True}])
        self.assertEqual(self.runtime.scope, second)

    def test_file_read_lease_blocks_writers_retention_and_rebind(self):
        first = self.scope
        second = {**first, "run_id": "second", "workspace_generation": "2"}
        now = int(time.time() * 1000)
        self.assertEqual(self.request({"op": "begin_file_read", "token": "read-1"}), {"token": "read-1"})
        with self.assertRaisesRegex(ValueError, "workspace read in progress"):
            self.request({"op": "begin_workspace_edit", "token": "edit-1"})
        with self.assertRaisesRegex(ValueError, "workspace read in progress"):
            self.start("true")
        self.request({"op": "end_file_read", "token": "read-1", "allow_expired": True})

        self.request({"op": "snapshot", "scope": first, "allow_expired": True})
        self.request({"op": "begin_file_read", "scope": first, "token": "read-2", "allow_expired": True})
        with self.assertRaisesRegex(ValueError, "operation in progress"):
            self.request({"op": "retain_scope", "scope": first, "allow_expired": True})
        self.request({"op": "end_file_read", "scope": first, "token": "read-2", "allow_expired": True})
        self.request({"op": "retain_scope", "scope": first, "allow_expired": True})
        self.request({"op": "bind_scope", "scope": second, "expires_at": now + 60_000})
        with self.assertRaisesRegex(ValueError, "superseded"):
            self.request({"op": "end_file_read", "scope": first, "token": "read-2", "allow_expired": True})

    def test_workspace_manifest_is_sorted_hashed_and_excludes_sources(self):
        (self.root / "b.txt").write_bytes(b"two")
        (self.root / "a.txt").write_bytes(b"one")
        (self.root / "sources").mkdir(exist_ok=True)
        (self.root / "sources" / "attachment.txt").write_text("external")
        self.assertEqual([item["path"] for item in workspace_files(self.root)], ["a.txt", "b.txt"])
        self.assertEqual(
            workspace_files(self.root)[0]["sha256"], "7692c3ad3540bb803c020b3aee66cd8887123234ea0c6e7143c0add73ff431ed"
        )

    def test_workspace_manifest_rejects_symlinks(self):
        (self.root / "link").symlink_to("/etc/passwd")
        with self.assertRaises(ValueError):
            workspace_files(self.root)


if __name__ == "__main__":
    unittest.main()
