"""Trusted, root-owned supervisor inside an ephemeral sandbox, never on the host."""

import base64
import ctypes
import errno
import hashlib
import hmac
import ipaddress
import json
import os
import pathlib
import pty
import re
import resource
import select
import shutil
import signal
import socket
import socketserver
import stat
import struct
import subprocess
import sys
import threading
import time
import uuid
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, suppress
from dataclasses import dataclass
from urllib.parse import urlsplit

DENIAL_SIGNATURES = (b"permission denied", b"operation not permitted", b"read-only file system")
BWRAP_FAILURE_SIGNATURES = (
    b"bwrap:",
    b"creating new namespace failed",
    b"namespace not permitted",
    b"sandbox hardening failed:",
)
SCMP_ACT_ALLOW = 0x7FFF0000
SCMP_ACT_ERRNO = 0x00050000
SCMP_CMP_NE = 1
SCMP_CMP_EQ = 4
SCMP_CMP_GE = 5
PR_SET_NO_NEW_PRIVS = 38


class ScmpArgCmp(ctypes.Structure):
    _fields_ = [
        ("arg", ctypes.c_uint),
        ("op", ctypes.c_int),
        ("datum_a", ctypes.c_uint64),
        ("datum_b", ctypes.c_uint64),
    ]


BROWSER_COMMAND = ["/opt/sandbox/browser"]
SESSION_BROWSER_COMMAND = [*BROWSER_COMMAND, "--session"]
BROWSER_UID = 1001


def signal_session_browser(sig):
    # Only PID 1 of this guest may signal the dedicated identity. Chromium
    # and its daemon create their own sessions and escape the initial group.
    if os.getpid() != 1 or sys.platform != "linux":
        raise RuntimeError("session browser requires the guest supervisor")
    subprocess.run(
        [sys.executable, "-I", "-c", "import os,sys; os.kill(-1,int(sys.argv[1]))", str(int(sig))],
        user=BROWSER_UID,
        group=BROWSER_UID,
        extra_groups=[],
        env={"PATH": "/usr/bin:/bin"},
        timeout=2,
        check=True,
    )


def command_seccomp_rules(mode):
    if mode not in ("restricted", "proxy", "browser"):
        raise ValueError("invalid command seccomp mode")
    rules = [
        (name, ())
        for name in (
            "ptrace",
            "process_vm_readv",
            "process_vm_writev",
            "request_key",
            "io_uring_setup",
            "io_uring_enter",
            "io_uring_register",
        )
    ]
    if mode == "restricted":
        rules.extend(
            (name, ())
            for name in (
                "connect",
                "accept",
                "accept4",
                "bind",
                "listen",
                "getpeername",
                "getsockname",
                "shutdown",
                "sendto",
                "sendmmsg",
                "recvmmsg",
                "getsockopt",
                "setsockopt",
            )
        )
        rules.extend(
            [
                ("socket", ((0, SCMP_CMP_NE, socket.AF_UNIX),)),
                ("socketpair", ((0, SCMP_CMP_NE, socket.AF_UNIX),)),
            ]
        )
    else:
        # libseccomp rejects two comparisons on the same argument in one rule,
        # so express `domain != INET && domain != INET6` as exact denials for
        # the complete Linux address-family range. Unknown values in this
        # bounded range remain denied as the kernel adds families.
        rules.extend(
            ("socket", ((0, SCMP_CMP_EQ, family),))
            for family in range(64)
            if family not in (socket.AF_INET, socket.AF_INET6) and not (mode == "browser" and family == socket.AF_UNIX)
        )
        rules.append(("socket", ((0, SCMP_CMP_GE, 64),)))
        rules.append(("socketpair", ((0, SCMP_CMP_NE, socket.AF_UNIX),)))
    return rules


def apply_command_seccomp(mode):
    libc = ctypes.CDLL(None, use_errno=True)
    libc.prctl.argtypes = [ctypes.c_int, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_ulong, ctypes.c_ulong]
    libc.prctl.restype = ctypes.c_int
    if libc.prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0:
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code))

    seccomp = ctypes.CDLL("libseccomp.so.2")
    seccomp.seccomp_init.argtypes = [ctypes.c_uint32]
    seccomp.seccomp_init.restype = ctypes.c_void_p
    seccomp.seccomp_syscall_resolve_name.argtypes = [ctypes.c_char_p]
    seccomp.seccomp_syscall_resolve_name.restype = ctypes.c_int
    seccomp.seccomp_rule_add_array.argtypes = [
        ctypes.c_void_p,
        ctypes.c_uint32,
        ctypes.c_int,
        ctypes.c_uint,
        ctypes.POINTER(ScmpArgCmp),
    ]
    seccomp.seccomp_rule_add_array.restype = ctypes.c_int
    seccomp.seccomp_load.argtypes = [ctypes.c_void_p]
    seccomp.seccomp_load.restype = ctypes.c_int
    seccomp.seccomp_release.argtypes = [ctypes.c_void_p]
    seccomp.seccomp_release.restype = None

    context = seccomp.seccomp_init(SCMP_ACT_ALLOW)
    if not context:
        raise RuntimeError("libseccomp could not create a filter")
    deny = SCMP_ACT_ERRNO | errno.EPERM
    try:
        for name, conditions in command_seccomp_rules(mode):
            syscall = seccomp.seccomp_syscall_resolve_name(name.encode())
            if syscall < 0:
                raise RuntimeError(f"libseccomp does not know syscall {name}")
            comparisons = (ScmpArgCmp * len(conditions))(
                *(ScmpArgCmp(argument, operator, value, 0) for argument, operator, value in conditions)
            )
            result = seccomp.seccomp_rule_add_array(
                context,
                deny,
                syscall,
                len(conditions),
                comparisons if conditions else None,
            )
            if result < 0:
                raise OSError(-result, f"libseccomp rejected rule for {name}")
        result = seccomp.seccomp_load(context)
        if result < 0:
            raise OSError(-result, "libseccomp could not load the command filter")
    finally:
        seccomp.seccomp_release(context)


def normalized_host(value):
    value = value.strip().lower().rstrip(".")
    if not value or len(value) > 253 or any(char not in "abcdefghijklmnopqrstuvwxyz0123456789.-" for char in value):
        raise ValueError("invalid sandbox network host")
    if value == "localhost" or value.endswith(".localhost") or value == "metadata.google.internal":
        raise ValueError("sandbox network target is not public")
    try:
        address = ipaddress.ip_address(value)
    except ValueError:
        return value
    if not address.is_global:
        raise ValueError("sandbox network target is not public")
    return value


def parse_egress_gateway(value):
    parsed = urlsplit(value)
    if parsed.scheme == "unix" and not parsed.netloc and parsed.path.startswith("/"):
        return ("unix", parsed.path)
    if (
        parsed.scheme == "http"
        and parsed.hostname
        and parsed.port
        and not parsed.username
        and not parsed.password
        and parsed.path in ("", "/")
        and not parsed.query
        and not parsed.fragment
    ):
        return ("tcp", (parsed.hostname, parsed.port))
    raise ValueError("invalid sandbox egress gateway")


def parse_proxy_target(method, target):
    if method.upper() == "CONNECT":
        host, raw_port = target.rsplit(":", 1)
        if not raw_port.isdecimal():
            raise ValueError("invalid CONNECT port")
        port, protocol = int(raw_port), "https"
    else:
        parsed = urlsplit(target)
        if parsed.scheme != "http" or not parsed.hostname:
            raise ValueError("expected an absolute HTTP URL")
        host, protocol = parsed.hostname, "http"
        port = parsed.port
        if port is None:
            port = 80
    if not 1 <= port <= 65535:
        raise ValueError("invalid proxy destination port")
    return host, port, protocol


class CommandEgressBroker:
    def __init__(self, upstream, auth_secret, policy, on_denied, review=None):
        self.upstream = parse_egress_gateway(upstream)
        if len(auth_secret) < 32:
            raise ValueError("sandbox egress authentication secret is unavailable")
        self.auth_secret = auth_secret.encode()
        self.environment_id = policy["environment_id"]
        self.public = policy["type"] == "public"
        self.endpoints = {
            (normalized_host(endpoint["host"]), endpoint["port"], endpoint["protocol"])
            for endpoint in policy.get("endpoints", [])
        }
        self.review = review
        self.on_denied = on_denied
        self.token = uuid.uuid4().hex
        self.violation = None
        self.lock = threading.Lock()
        self.connections = set()
        self.paused = False
        owner = self

        class Handler(socketserver.BaseRequestHandler):
            def handle(self):
                owner.registered_handle(self.request)

        self.server = socketserver.ThreadingTCPServer(("127.0.0.1", 0), Handler, bind_and_activate=True)
        self.server.daemon_threads = True
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    @property
    def url(self):
        return f"http://sandbox:{self.token}@127.0.0.1:{self.server.server_address[1]}"

    def deny(self, connection, host, port, protocol):
        with self.lock:
            if self.violation is None:
                self.violation = {
                    "type": "network",
                    "environment_id": self.environment_id,
                    "host": host,
                    "port": port,
                    "protocol": protocol,
                }
        with suppress(OSError):
            connection.sendall(b"HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
        self.on_denied()

    @staticmethod
    def reject_unauthorized(connection):
        with suppress(OSError):
            connection.sendall(
                b'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="sandbox"\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'
            )

    def connect_upstream(self):
        kind, address = self.upstream
        if kind == "unix":
            upstream = socket.socket(socket.AF_UNIX)
            upstream.settimeout(10)
            upstream.connect(address)
            return upstream
        return socket.create_connection(address, timeout=10)

    def endpoint_token(self, host, port, protocol):
        expires = int(time.time()) + 60
        payload = f"{expires}\n{protocol}\n{host}\n{port}".encode()
        encoded = base64.urlsafe_b64encode(payload).decode().rstrip("=")
        signature = hmac.new(self.auth_secret, payload, hashlib.sha256).hexdigest()
        return f"{encoded}.{signature}"

    def registered_handle(self, connection):
        with self.lock:
            if self.paused:
                return
            self.connections.add(connection)
        try:
            self.handle(connection)
        finally:
            with self.lock:
                self.connections.discard(connection)
            with suppress(OSError):
                connection.shutdown(socket.SHUT_RDWR)

    def handle(self, connection):
        connection.settimeout(10)
        data = bytearray()
        while b"\r\n\r\n" not in data:
            chunk = connection.recv(4096)
            if not chunk:
                return
            data.extend(chunk)
            if len(data) > 65536:
                return
        head, tail = bytes(data).split(b"\r\n\r\n", 1)
        lines = head.split(b"\r\n")
        try:
            method, target, version = lines[0].decode("ascii").split(" ", 2)
            headers = {}
            forwarded = []
            for line in lines[1:]:
                name, value = line.split(b":", 1)
                key = name.decode("ascii").lower()
                headers[key] = value.strip().decode("latin1")
                if key not in ("proxy-authorization", "x-sandbox-endpoint-authorization"):
                    forwarded.append(line)
            expected = "Basic " + base64.b64encode(f"sandbox:{self.token}".encode()).decode()
            if headers.get("proxy-authorization") != expected:
                self.reject_unauthorized(connection)
                return
            try:
                host_text, port, protocol = parse_proxy_target(method, target)
            except ValueError:
                connection.sendall(b"HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
                return
            try:
                host = normalized_host(host_text)
            except ValueError:
                self.deny(connection, host_text.lower().rstrip(".") or "invalid", port, protocol)
                return
            if (
                not self.public
                and (host, port, protocol) not in self.endpoints
                and (self.review is None or not self.review(connection, self.environment_id, host, port, protocol))
            ):
                self.deny(connection, host, port, protocol)
                return
            forwarded.append(f"X-Sandbox-Endpoint-Authorization: {self.endpoint_token(host, port, protocol)}".encode())
            with self.connect_upstream() as upstream:
                upstream.sendall(
                    b"\r\n".join([f"{method} {target} {version}".encode(), *forwarded]) + b"\r\n\r\n" + tail
                )
                sockets = [connection, upstream]
                while sockets:
                    readable, _, _ = select.select(sockets, [], [], 30)
                    if not readable:
                        return
                    for source in readable:
                        chunk = source.recv(16384)
                        if not chunk:
                            return
                        (upstream if source is connection else connection).sendall(chunk)
        except OSError, UnicodeError, ValueError:
            with suppress(OSError):
                connection.sendall(b"HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")

    def pause(self):
        with self.lock:
            self.paused = True
            connections = list(self.connections)
        for connection in connections:
            with suppress(OSError):
                connection.shutdown(socket.SHUT_RDWR)
            with suppress(OSError):
                connection.close()

    def resume(self):
        with self.lock:
            self.paused = False

    def close(self):
        self.pause()
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)


@dataclass
class MountRegistration:
    parent_fd: int
    identity: os.stat_result
    users: int = 1


class SyntheticMountTargets:
    """One guest supervisor owns the temporary mountpoints of all active launches."""

    def __init__(self, root):
        self.root = root.resolve()
        self.lock = threading.Lock()
        self.targets = {}

    def acquire(self, path, lifetime, *, directory=True):
        with self.lock:
            if path in self.targets:
                self.targets[path].users += 1
            elif path.exists():
                return
            else:
                # Anchor creation and cleanup to directories in the authorized guest
                # workspace. Never follow a replaceable path as the supervisor.
                parts = path.relative_to(self.root).parts
                parent = os.open(self.root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
                try:
                    for part in parts[:-1]:
                        child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
                        os.close(parent)
                        parent = child
                    try:
                        if directory:
                            os.mkdir(parts[-1], 0o555, dir_fd=parent)
                        else:
                            fd = os.open(
                                parts[-1], os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o444, dir_fd=parent
                            )
                            os.close(fd)
                    except FileExistsError:
                        return
                    identity = os.stat(parts[-1], dir_fd=parent, follow_symlinks=False)
                    self.targets[path] = MountRegistration(os.dup(parent), identity)
                finally:
                    os.close(parent)
            lifetime.callback(self.release, path)

    def release(self, path):
        with self.lock:
            target = self.targets[path]
            target.users -= 1
            if target.users:
                return
            del self.targets[path]
            parent, identity = target.parent_fd, target.identity
            try:
                current = os.stat(path.name, dir_fd=parent, follow_symlinks=False)
                if os.path.samestat(identity, current):
                    if stat.S_ISDIR(identity.st_mode):
                        os.rmdir(path.name, dir_fd=parent)
                    elif current.st_size == 0:
                        os.unlink(path.name, dir_fd=parent)
            except OSError as error:
                if error.errno not in (errno.ENOENT, errno.ENOTEMPTY, errno.EEXIST):
                    raise
            finally:
                os.close(parent)


PLAN_NODE = "/usr/local/bin/node"


def plugin_cli_dirs(selection):
    if not selection:
        return []
    directories = []
    names = set()
    for key in selection.split(":"):
        if not re.fullmatch(r"[a-z0-9][a-z0-9._-]*@[0-9][a-zA-Z0-9.+-]*", key):
            raise ValueError("invalid plugin CLI")
        name = key.split("@", 1)[0]
        directory = pathlib.Path("/opt/plugin-clis") / key
        binary = directory / name
        if name in names or not binary.is_file() or not os.access(binary, os.X_OK):
            raise ValueError(f"plugin CLI unavailable: {key}")
        names.add(name)
        directories.append(str(directory))
    return directories


def bwrap_argv(request, root, uid, gid, pids, targets, lifetime, cli_dirs=()):
    argv = request.get("command")
    if (
        not isinstance(argv, list)
        or not argv
        or not argv[0]
        or not all(isinstance(arg, str) and "\0" not in arg for arg in argv)
    ):
        raise RuntimeError("invalid sandbox command argv")
    sandbox = request["sandbox"]
    profile = sandbox["launch"]
    guest = [sys.executable, "-I", str(pathlib.Path(__file__).resolve()), "guest", str(pids)]
    browser = argv in (BROWSER_COMMAND, SESSION_BROWSER_COMMAND)
    if browser and (
        profile["type"] != "linux-seccomp"
        or not profile.get("network")
        or request.get("env")
        or profile["file_system"]["root"] != "read"
        or any(entry["access"] == "write" for entry in profile["file_system"]["entries"])
    ):
        raise RuntimeError("invalid browser launch")
    if profile["type"] == "none":
        return [*guest, "none", *argv]
    if profile["type"] != "linux-seccomp":
        raise RuntimeError("cloud executor cannot enforce the requested permission profile")
    if not pathlib.Path("/usr/bin/bwrap").is_file():
        raise RuntimeError("bubblewrap is unavailable")
    if "network" not in profile:
        raise RuntimeError("managed permission profile requires a network policy")
    restricted = profile["network"] is None
    launch = {
        "fileSystem": profile["file_system"],
        "restrictedNetwork": restricted,
        "browser": browser,
        "cliDirectories": cli_dirs,
        "uid": uid,
        "gid": gid,
        "cwd": request.get("workdir") or str(root),
        "command": [*guest, "browser" if browser else "restricted" if restricted else "proxy", *argv],
    }
    plan = subprocess.run(
        [PLAN_NODE, str(pathlib.Path(__file__).resolve().with_name("bwrap.mts"))],
        input=json.dumps(launch),
        capture_output=True,
        text=True,
        cwd="/",
        env={"PATH": "/usr/local/bin:/usr/bin:/bin", "LANG": "C.UTF-8"},
        check=False,
        **({"user": uid, "group": gid, "extra_groups": []} if os.getuid() == 0 else {}),
    )
    if plan.returncode:
        raise RuntimeError(plan.stderr.strip() or "Linux sandbox preparation failed")
    prepared = json.loads(plan.stdout)
    for target in prepared["targets"]:
        targets.acquire(pathlib.Path(target["path"]), lifetime, directory=target["directory"])
    return prepared["args"]


def safe_open(root, name, *, write=False, owner=None):
    parts = pathlib.PurePosixPath(name).parts
    if not parts or name.startswith("/") or any(p in ("..", ".") for p in parts):
        raise ValueError("file path must be relative to the workspace")
    directory = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        for part in parts[:-1]:
            if write:
                with suppress(FileExistsError):
                    os.mkdir(part, mode=0o755, dir_fd=directory)
                if owner is not None:
                    os.chown(part, *owner, dir_fd=directory, follow_symlinks=False)
            child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=directory)
            os.close(directory)
            directory = child
        flags = os.O_NOFOLLOW | os.O_NONBLOCK | (os.O_WRONLY | os.O_CREAT if write else os.O_RDONLY)
        fd = os.open(parts[-1], flags, 0o644, dir_fd=directory)
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            os.close(fd)
            raise ValueError("only regular, unlinked workspace files may be transferred")
        if write:
            os.ftruncate(fd, 0)
        return fd
    finally:
        os.close(directory)


def sha256_fd(fd):
    digest = hashlib.sha256()
    position = os.lseek(fd, 0, os.SEEK_CUR)
    os.lseek(fd, 0, os.SEEK_SET)
    while True:
        chunk = os.read(fd, 65536)
        if not chunk:
            break
        digest.update(chunk)
    os.lseek(fd, position, os.SEEK_SET)
    return digest.hexdigest()


def safe_unlink(root, name, expected_sha256):
    fd = safe_open(root, name)
    try:
        before = os.fstat(fd)
        if sha256_fd(fd) != expected_sha256:
            raise ValueError("file changed; reread it before deleting")
    finally:
        os.close(fd)
    parts = pathlib.PurePosixPath(name).parts
    directory = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        for part in parts[:-1]:
            child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=directory)
            os.close(directory)
            directory = child
        current = os.stat(parts[-1], dir_fd=directory, follow_symlinks=False)
        if (current.st_dev, current.st_ino) != (before.st_dev, before.st_ino):
            raise ValueError("file changed during delete")
        os.unlink(parts[-1], dir_fd=directory)
    finally:
        os.close(directory)


class Output:
    def __init__(self, limit):
        self.limit = limit
        self.data = bytearray()
        self.base = 0

    def append(self, chunk):
        self.data.extend(chunk)
        excess = max(0, len(self.data) - self.limit)
        if excess:
            del self.data[:excess]
            self.base += excess

    def read(self, offset, binary, page_size=None):
        end = self.base + len(self.data)
        if offset < 0 or offset > end:
            raise ValueError("invalid output cursor")
        if page_size:
            end = min(end, max(offset, self.base) + page_size)
        data = bytes(self.data[max(0, offset - self.base) : end - self.base])
        payload = base64.b64encode(data).decode("ascii") if binary else data.decode("utf-8", errors="replace")
        return payload, end, offset < self.base


class Process:
    def __init__(self, request, root, output_root, uid, gid, output_limit, max_timeout, expire, pids, targets):
        self.mount_lifetime = ExitStack()
        self.id = uuid.uuid4().hex
        self.scope = request.get("scope")
        self.request = {
            k: request.get(k)
            for k in (
                "command",
                "workdir",
                "env",
                "tty",
                "binary_io",
                "pipe_stdin",
                "timeout_ms",
                "sandbox",
                "retain_output",
            )
        }
        self.condition = threading.Condition()
        self.network_review = None
        self.network_answer = None
        self.network_review_key = None
        self.network_review_waiters = 0
        self.stdin_lock = threading.Lock()
        self.writes = {}
        # One inline PNG (4 MiB) expands in JSON. Page its bytes through the normal bounded control replies.
        self.session_browser = request["command"] == SESSION_BROWSER_COMMAND
        self.parked = False
        self.browser_deadline = None
        self.browser = (self.session_browser or request["command"] == BROWSER_COMMAND) and self.request["binary_io"]
        if self.session_browser:
            uid = gid = BROWSER_UID
        self.stdout = Output(6 * 1024 * 1024 if self.browser else output_limit)
        self.stderr = Output(output_limit)
        self.termination = None
        self.expire = expire
        self.pty_fd = None
        self.process = None
        self.egress_broker = None
        self.retention_error = None
        self.retained_output = None
        self.retained_output_path = None
        if request.get("retain_output"):
            try:
                output_root.mkdir(mode=0o755, parents=True, exist_ok=True)
                os.chmod(output_root, 0o755)
                self.retained_output_path = output_root / f"{self.id}.log"
                descriptor = os.open(self.retained_output_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o444)
                self.retained_output = os.fdopen(descriptor, "wb", buffering=0)
            except OSError as error:
                self.retained_output_path = None
                self.finish_start_error("start-error", f"failed to retain complete command output: {error}")
                return
        workdir = request.get("workdir") or "/workspace"
        relative = pathlib.PurePosixPath(workdir).relative_to("/workspace")
        cwd = (root / str(relative)).resolve()
        if not cwd.is_relative_to(root.resolve()) or not cwd.is_dir():
            raise ValueError("workdir must be an existing workspace directory")
        env = {
            "PATH": "/usr/local/bin:/usr/bin:/bin",
            "HOME": str(root / ".home"),
            "LANG": "C.UTF-8",
            "TERM": "xterm-256color",
            "PYTHONUNBUFFERED": "1",
        }
        protected_env = {
            "HOME",
            "PATH",
            "HTTP_PROXY",
            "HTTPS_PROXY",
            "http_proxy",
            "https_proxy",
            "ALL_PROXY",
            "all_proxy",
            "NO_PROXY",
            "no_proxy",
        }
        for key, value in (request.get("env") or {}).items():
            if key in protected_env or key.startswith(("LD_", "DYLD_")):
                continue
            env[key] = value
        sandbox = request.get("sandbox")
        if not isinstance(sandbox, dict):
            raise ValueError("sandbox attempt is required")
        profile = sandbox.get("launch")
        if not isinstance(profile, dict):
            raise ValueError("sandbox launch is required")
        network = profile.get("network") if profile.get("type") == "linux-seccomp" else None
        if network and network.get("type") in ("managed", "public"):
            upstream = os.environ.get("SANDBOX_EGRESS_GATEWAY")
            if not upstream:
                self.finish_start_error("sandbox-unavailable", "sandbox egress gateway is unavailable")
                return
            try:
                self.egress_broker = CommandEgressBroker(
                    upstream,
                    os.environ.get("SANDBOX_EGRESS_AUTH_SECRET", ""),
                    network,
                    self.kill,
                    self.review_connection if sandbox.get("review_network") else None,
                )
                for key in ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"):
                    env[key] = self.egress_broker.url
                env["NO_PROXY"] = env["no_proxy"] = ""
            except (OSError, ValueError) as error:
                self.finish_start_error("sandbox-unavailable", f"sandbox egress broker failed: {error}")
                return
        options = {"cwd": cwd, "env": env, "start_new_session": True}
        try:
            cli_dirs = plugin_cli_dirs(env.pop("COMER_PLUGIN_CLIS", None))
            if cli_dirs:
                env["PATH"] = os.pathsep.join([*cli_dirs, env["PATH"]])
            argv = bwrap_argv(request, root, uid, gid, pids, targets, self.mount_lifetime, cli_dirs)
        except (RuntimeError, OSError, ValueError) as error:
            if self.egress_broker:
                self.egress_broker.close()
            self.finish_start_error("sandbox-unavailable", str(error))
            return
        # Map the guest identity into bubblewrap. Session Chromium has its
        # own UID and only reads the workspace. Writers run as its owner.
        if os.getuid() == 0:
            options.update(user=uid, group=gid, extra_groups=[])
        if request.get("tty"):
            try:
                master, slave = pty.openpty()
            except OSError as error:
                if self.egress_broker:
                    self.egress_broker.close()
                self.finish_start_error("start-error", str(error))
                return
            self.pty_fd = master
            try:
                self.process = subprocess.Popen(argv, stdin=slave, stdout=slave, stderr=slave, **options)
            except BaseException as error:
                os.close(master)
                if self.egress_broker:
                    self.egress_broker.close()
                self.finish_start_error("start-error", str(error))
                return
            finally:
                os.close(slave)
            readers = [(master, self.stdout)]
        else:
            try:
                pipe = not request.get("binary_io") or request.get("pipe_stdin")
                self.process = subprocess.Popen(
                    argv,
                    stdin=subprocess.PIPE if pipe else subprocess.DEVNULL,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    **options,
                )
            except BaseException as error:
                if self.egress_broker:
                    self.egress_broker.close()
                self.finish_start_error("start-error", str(error))
                return
            readers = [(self.process.stdout.fileno(), self.stdout), (self.process.stderr.fileno(), self.stderr)]
        # The broker thread can reject a request after the child starts but
        # before Popen is stored above. Recheck after assignment so that the
        # command-scoped grant is revoked immediately in either interleaving.
        if self.egress_broker and self.egress_broker.violation:
            self.kill()
        self.readers = [threading.Thread(target=self.collect, args=pair, daemon=True) for pair in readers]
        for thread in self.readers:
            thread.start()
        requested_timeout = request.get("timeout_ms")
        timeout = min(max_timeout, requested_timeout) / 1000 if requested_timeout is not None else None
        self.waiter = threading.Thread(target=self.wait, args=(timeout,), daemon=True)
        self.waiter.start()

    def limit_browser_lease(self, expires_at):
        def revoke():
            with self.condition:
                if self.browser_deadline is timer and not self.parked and self.termination is None:
                    self.kill()

        with self.condition:
            if self.termination is not None:
                return
            if self.browser_deadline:
                self.browser_deadline.cancel()
            timer = self.browser_deadline = threading.Timer(expires_at / 1000 - time.time(), revoke)
            self.browser_deadline.daemon = True
            self.browser_deadline.start()

    def reconnect(self, request):
        # Scope binding already drained every previous request and cleared the
        # old handle table. Never reuse a control handle, cursor or stdin key.
        with self.condition:
            if not self.parked or self.scope == request["scope"] or self.termination is not None:
                raise ValueError("session browser is unavailable")
            if self.request["sandbox"]["launch"] != request["sandbox"]["launch"] or any(
                request.get(key) != value for key, value in self.request.items() if key != "sandbox"
            ):
                raise ValueError("session browser launch changed")
            self.scope = request["scope"]
            self.request["sandbox"] = request["sandbox"]
            self.id = uuid.uuid4().hex
            for output in (self.stdout, self.stderr):
                output.data.clear()
                output.base = 0
            self.writes.clear()
            self.egress_broker.resume()
            try:
                signal_session_browser(signal.SIGCONT)
            except BaseException:
                self.kill()
                raise
            self.parked = False

    def finish_start_error(self, kind, message):
        try:
            self.mount_lifetime.close()
        except OSError as error:
            message = f"{message}; sandbox mount cleanup failed: {error}"
        if self.retained_output is not None:
            with suppress(OSError):
                self.retained_output.close()
            self.retained_output = None
        self.termination = {"type": kind, "message": message[:4096] or kind}
        self.readers = []
        self.waiter = threading.Thread(target=lambda: None, daemon=True)
        self.waiter.start()

    def collect(self, fd, output):
        while True:
            try:
                chunk = os.read(fd, 16384)
            except OSError:
                break
            if not chunk:
                break
            with self.condition:
                if self.retained_output is not None:
                    try:
                        remaining = memoryview(chunk)
                        while remaining:
                            written = self.retained_output.write(remaining)
                            if not written:
                                raise OSError("retained output write made no progress")
                            remaining = remaining[written:]
                    except OSError as error:
                        self.retention_error = error
                        self.kill()
                        break
                output.append(chunk)
                if self.browser:
                    self.condition.notify_all()

    def kill(self):
        # The leader can already be a zombie when the final cleanup races its
        # successful timeout kill. macOS may report EPERM for that dead process
        # group instead of ESRCH; cleanup is already complete in that state.
        if self.process is not None:
            with suppress(ProcessLookupError, PermissionError):
                os.killpg(self.process.pid, signal.SIGKILL)

    def wait(self, timeout):
        try:
            code = self.process.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            self.kill()
            # A managed command has a private PID namespace with a parent-death signal.
            # Bypassed commands share the guest namespace and require guest-wide cleanup.
            if self.request["sandbox"]["launch"]["type"] == "none":
                self.expire()
            code = self.process.wait()
            termination = {"type": "timeout", "timeout_ms": int(timeout * 1000)}
        finally:
            # A completed shell must not leave descendants holding pipes or running
            # without a live session. Long-lived programs run as foreground commands.
            self.kill()
        try:
            self.mount_lifetime.close()
        except OSError as error:
            termination = {"type": "start-error", "message": f"sandbox mount cleanup failed: {error}"}
        for reader in self.readers:
            reader.join(timeout=2)
        if self.retained_output is not None:
            try:
                self.retained_output.close()
            except OSError as error:
                self.retention_error = error
            self.retained_output = None
        if self.pty_fd is not None:
            os.close(self.pty_fd)
        for stream in (self.process.stdin, self.process.stdout, self.process.stderr):
            if stream:
                stream.close()
        stderr = bytes(self.stderr.data).lower()
        if self.retention_error is not None:
            termination = {
                "type": "start-error",
                "message": f"failed to retain complete command output: {self.retention_error}"[:4096],
            }
        elif "termination" not in locals():
            if code != 0 and any(signature in stderr for signature in BWRAP_FAILURE_SIGNATURES):
                termination = {
                    "type": "sandbox-unavailable",
                    "message": bytes(self.stderr.data).decode("utf-8", errors="replace")[:4096] or "bubblewrap failed",
                }
            else:
                violation = self.egress_broker.violation if self.egress_broker else None
                if (
                    self.request["sandbox"]["launch"]["type"] == "linux-seccomp"
                    and code != 0
                    and not violation
                    and any(signature in stderr for signature in DENIAL_SIGNATURES)
                ):
                    denied = next(
                        (
                            entry
                            for entry in self.request["sandbox"]["launch"].get("file_system", {}).get("entries", [])
                            if entry["access"] == "deny" and entry["path"].encode() in stderr
                        ),
                        None,
                    )
                    violation = {
                        "type": "file-system",
                        "operation": "read" if denied else "write",
                        "path": denied["path"] if denied else self.request.get("workdir") or "/workspace",
                    }
                termination = (
                    {"type": "sandbox-violation", "violation": violation}
                    if violation
                    else {"type": "exit", "exit_code": code}
                )
        if self.egress_broker:
            self.egress_broker.close()
        with self.condition:
            self.termination = termination
            if self.browser_deadline:
                self.browser_deadline.cancel()
            self.condition.notify_all()

    def review_connection(self, connection, environment_id, host, port, protocol):
        # The socket is the physical operation. Concurrent sockets for the same
        # exact endpoint share one pending decision; distinct endpoints remain
        # serialized for the command's single visible review slot.
        closed = select.poll()
        closed.register(connection, select.POLLHUP | getattr(select, "POLLRDHUP", 0))
        key = (environment_id, host, port, protocol)
        with self.condition:
            while self.network_review is not None and self.network_review_key != key:
                if closed.poll(0):
                    raise ConnectionAbortedError
                self.condition.wait(0.1)
            if self.network_review is not None:
                self.network_review_waiters += 1
                try:
                    while self.network_answer is None:
                        if closed.poll(0):
                            raise ConnectionAbortedError
                        self.condition.wait(0.1)
                    return self.network_answer
                finally:
                    self.network_review_waiters -= 1
                    self.condition.notify_all()
            if closed.poll(0):
                raise ConnectionAbortedError
            self.network_review = {
                "id": uuid.uuid4().hex,
                "environment_id": environment_id,
                "host": host,
                "port": port,
                "protocol": protocol,
            }
            self.network_answer = None
            self.network_review_key = key
            self.network_review_waiters = 1
            self.condition.notify_all()
            try:
                while self.network_answer is None:
                    # If another socket joined the exact endpoint, keep its
                    # shared review alive even when the original socket closes.
                    if closed.poll(0) and self.network_review_waiters == 1:
                        raise ConnectionAbortedError
                    self.condition.wait(0.1)
                return self.network_answer
            finally:
                self.network_review_waiters -= 1
                self.condition.wait_for(lambda: self.network_review_waiters == 0)
                self.network_review = None
                self.network_answer = None
                self.network_review_key = None
                self.condition.notify_all()

    def snapshot(self, request):
        with self.condition:
            decision = request.get("network_decision")
            if (
                decision
                and self.network_review
                and self.network_review["id"] == decision["id"]
                and self.network_answer is None
            ):
                self.network_answer = decision["allow"]
                self.condition.notify_all()
            observed = request.get("observed_network_review")
            self.condition.wait_for(
                lambda: (
                    self.termination is not None
                    or self.parked
                    or (self.browser and self.stdout.base + len(self.stdout.data) > request.get("stdout_offset", 0))
                    or (self.network_review["id"] if self.network_review and self.network_answer is None else None)
                    != observed
                ),
                timeout=min(10000, request.get("yield_time_ms", 0)) / 1000,
            )
            binary = self.request["binary_io"]
            out, out_cursor, out_truncated = self.stdout.read(
                request.get("stdout_offset", 0), binary, 384 * 1024 if self.browser else None
            )
            err, err_cursor, err_truncated = self.stderr.read(request.get("stderr_offset", 0), binary)
            # Pollers drain every page. A cancel receipt confirms the joined process
            # even when the client has no interest in earlier screenshot bytes.
            drained = out_cursor == self.stdout.base + len(self.stdout.data)
            result = {
                "session_id": self.id,
                "stdout": out,
                "stderr": err,
                "termination": self.termination if drained or request.get("op") == "cancel" else None,
                "stdout_offset": out_cursor,
                "stderr_offset": err_cursor,
                "stdout_truncated": out_truncated,
                "stderr_truncated": err_truncated,
                "truncated": out_truncated or err_truncated,
            }
            if self.parked and drained:
                result["termination"] = {"type": "exit", "exit_code": 0}
            if self.network_review and self.network_answer is None and self.termination is None:
                result["network_review"] = self.network_review.copy()
            if self.retained_output_path is not None and self.retention_error is None:
                result["retained_output_path"] = str(self.retained_output_path)
            return result

    def write(self, request):
        chars = request.get("chars", "")
        binary = request.get("stdin_base64")
        eof = request.get("close_stdin", False)
        if not chars and binary is None and not eof:
            return
        if (binary is not None or eof) and (
            not self.request["pipe_stdin"] or self.pty_fd is not None or chars or (eof and binary is not None)
        ):
            raise ValueError("invalid binary stdin operation")
        data = base64.b64decode(binary, validate=True) if binary is not None else chars.encode()
        key = request["request_id"]
        identity = (eof, binary is not None, hashlib.sha256(data).digest())
        with self.stdin_lock:
            if key in self.writes:
                previous, complete = self.writes[key]
                if previous != identity:
                    raise ValueError("stdin request ID was reused with different input")
                if not complete:
                    raise ValueError("previous stdin write failed; input may have been partially delivered")
                return
            if self.termination is not None or self.parked:
                raise ValueError("process already exited")
            # Mark before writing: an ambiguous/partial write must never be replayed.
            self.writes[key] = (identity, False)
            if eof and self.session_browser:
                # A clean EOF ends the control lease. Cancellation kills the
                # process instead and cannot promote a partial command.
                with self.condition:
                    try:
                        signal_session_browser(signal.SIGSTOP)
                        self.egress_broker.pause()
                    except BaseException:
                        self.kill()
                        raise
                    self.parked = True
                    self.browser_deadline.cancel()
                    self.condition.notify_all()
            elif eof:
                self.process.stdin.close()
            elif chars == "\x03":
                os.killpg(self.process.pid, signal.SIGINT)
            else:
                if self.pty_fd is None and self.process.stdin is None:
                    raise ValueError("process stdin is closed")
                fd = self.pty_fd if self.pty_fd is not None else self.process.stdin.fileno()
                deadline = time.monotonic() + 5
                while data:
                    if time.monotonic() >= deadline:
                        raise TimeoutError("stdin did not drain; input was not retried")
                    _, ready, _ = select.select([], [fd], [], 0.1)
                    if ready:
                        data = data[os.write(fd, data[:1024]) :]
            self.writes[key] = (identity, True)


@dataclass
class DelegatedLease:
    scope: dict
    expires_at: int
    requests: int = 0
    closed: bool = False


class Runtime:
    def __init__(
        self,
        root,
        *,
        output_root=None,
        uid=1000,
        gid=1000,
        output_limit=65536,
        max_timeout=1800000,
        max_processes=64,
        pids=0,
        workspace_edit_wait=10,
        temp_root=None,
    ):
        self.root = pathlib.Path(root)
        self.output_root = pathlib.Path(output_root) if output_root is not None else self.root / ".runtime-output"
        self.uid, self.gid = uid, gid
        self.output_limit, self.max_timeout, self.max_processes = output_limit, max_timeout, max_processes
        self.processes, self.requests = OrderedDict(), {}
        self.session_browser = None
        self.launcher = None
        self.lock = threading.Lock()
        self.closed = False
        self.retained = False
        self.scope = None
        self.members = {}
        self.scope_expires_at = 0
        self.owner_detached = False
        self.scope_requests = 0
        self.binding = False
        self.file_reads = {}
        self.edit_owner = None
        self.workspace_edit = None
        self.workspace_edit_wait = workspace_edit_wait
        self.temp_root = pathlib.Path(temp_root) if temp_root is not None else None
        self.targets = SyntheticMountTargets(self.root)
        self.pids = pids
        (self.root / ".home").mkdir(exist_ok=True)
        if os.getuid() == 0:
            os.chown(self.root / ".home", uid, gid)

    def request(self, request):
        op = request["op"]
        if op == "health":
            with self.lock:
                return {"ready": not self.closed and not self.binding, "retained": self.retained}
        if op == "bind_scope":
            return self.bind_scope(request)
        member = self.begin_scope_request(request)
        try:
            return self.scoped_request(request)
        finally:
            with self.lock:
                self.scope_requests -= 1
                if member is not None:
                    member.requests -= 1

    def bind_scope(self, request):
        scope = request["scope"]
        generation = int(scope["workspace_generation"])
        expires_at = int(request["expires_at"])
        if generation <= 0 or expires_at <= int(time.time() * 1000):
            raise ValueError("invalid workspace binding")
        with self.lock:
            if self.binding:
                raise ValueError("sandbox scope is superseded by a newer workspace generation")
            if "environment" in scope:
                if self.closed or scope["environment"] != self.scope or scope["session_id"] == self.scope["session_id"]:
                    raise ValueError("sandbox scope is superseded")
                previous = self.members.get(scope["session_id"])
                if previous and previous.scope == scope:
                    if previous.closed:
                        raise ValueError("sandbox scope is superseded")
                    previous.expires_at = expires_at
                else:
                    if previous and (not previous.closed or generation <= int(previous.scope["workspace_generation"])):
                        raise ValueError("previous delegated sandbox scope is active or superseded")
                    self.members[scope["session_id"]] = DelegatedLease(scope, expires_at)
                return {"bound": True}
            current_generation = int(self.scope["workspace_generation"]) if self.scope is not None else 0
            if self.scope == scope:
                if self.closed or self.owner_detached:
                    raise ValueError("workspace generation was already finalized")
                self.scope_expires_at = expires_at
                if self.session_browser and self.session_browser.scope == scope and not self.session_browser.parked:
                    self.session_browser.limit_browser_lease(expires_at)
                return {"bound": True}
            if self.scope and scope["session_id"] != self.scope["session_id"]:
                raise ValueError("workspace belongs to another session")
            if generation <= current_generation:
                raise ValueError("sandbox scope is superseded by a newer workspace generation")
            if self.scope is not None and (not self.closed or not self.retained):
                raise ValueError("previous sandbox attempt is not retained")
            if self.workspace_edit is not None:
                raise ValueError("workspace edit already in progress")
            if self.scope_requests or self.file_reads:
                raise ValueError("previous sandbox attempt still has an active operation")
            self.binding = True
        try:
            reset_directory(self.root / "sources", uid=0, gid=0)
            reset_directory(self.root / ".home", uid=self.uid, gid=self.gid)
            if self.temp_root is not None:
                # Keep the sticky shared temp directory root-owned. The trusted
                # supervisor intentionally lacks CAP_FOWNER, so transferring
                # /tmp itself to the guest UID would prevent the next workspace
                # generation from deleting guest-owned cache entries.
                reset_directory(self.temp_root, uid=0, gid=0, mode=0o1777)
            reset_directory(self.output_root, uid=0, gid=0)
            with self.lock:
                self.members.clear()
                self.processes.clear()
                self.requests.clear()
                self.scope = scope
                self.owner_detached = False
                self.scope_expires_at = expires_at
                self.closed = False
                self.retained = False
                self.binding = False
            return {"bound": True}
        except BaseException:
            with self.lock:
                self.binding = False
            raise

    def begin_scope_request(self, request):
        with self.lock:
            scope = request.get("scope") or {}
            member = None
            deadline = self.scope_expires_at
            if "environment" in scope:
                member = self.members.get(scope["session_id"])
                if self.closed or not member or member.scope != scope or member.closed:
                    raise ValueError("sandbox scope is superseded")
                deadline = min(deadline, member.expires_at)
            elif scope != self.scope:
                raise ValueError("sandbox scope is superseded by a newer workspace generation")
            elif self.owner_detached:
                # The root identity can still bind members and perform its final
                # snapshot. Only the frozen finalizer can read the files.
                allowed = {"assert_scope", "terminate_all_processes", "snapshot", "retain_scope", "destroy_scope"}
                if self.closed:
                    allowed.update({"begin_file_read", "end_file_read"})
                if request["op"] not in allowed:
                    raise ValueError("sandbox scope is superseded")
            if self.binding:
                raise ValueError("sandbox scope is superseded by a newer workspace generation")
            if not request.get("allow_expired", False) and int(time.time() * 1000) >= deadline:
                raise ValueError("sandbox compute deadline expired")
            self.scope_requests += 1
            if member is not None:
                member.requests += 1
            return member

    def blocks_file_access(self, scope, *, allow_browser):
        # Only the fixed, read-only browser can coexist with a read or an
        # exclusive create by its own execution. Never overlap a replacement.
        return any(
            process.termination is None and not (allow_browser and process.browser and process.scope == scope)
            for process in self.processes.values()
        )

    def scoped_request(self, request):
        op = request["op"]
        if op == "assert_scope":
            return {"bound": True}
        scope = request["scope"]
        if "environment" in scope and op in {"snapshot", "retain_scope"}:
            raise ValueError("only the environment owner can finalize the workspace")
        if op == "terminate_all_processes" or (op == "destroy_scope" and "environment" in scope):
            with self.lock:
                member = self.members[scope["session_id"]] if "environment" in scope else None
                requests = (
                    member.requests if member else self.scope_requests - sum(m.requests for m in self.members.values())
                )
                if requests > 1 or self.edit_owner == scope or scope in self.file_reads.values():
                    raise ValueError("workspace operation in progress")
                if member:
                    member.closed = True
                else:
                    self.owner_detached = True
                processes = [p for p in self.processes.values() if p.scope == scope and not p.parked]
            for process in processes:
                process.kill()
            for process in processes:
                process.waiter.join()
            return {"terminated": True} if op == "terminate_all_processes" else {"destroying": True}
        if op == "destroy_scope":
            self.close()
            return {"destroying": True}
        if op == "retain_scope":
            with self.lock:
                if not self.closed:
                    raise ValueError("sandbox must be finalized before retention")
                if self.workspace_edit is not None:
                    raise ValueError("workspace edit in progress")
                if self.scope_requests != 1 or self.file_reads:
                    raise ValueError("workspace operation in progress")
                self.retained = True
            return {"retained": True}
        if op == "inventory":
            with self.lock:
                if self.closed:
                    raise ValueError("sandbox is closing")
                if self.workspace_edit is not None:
                    raise ValueError("workspace edit in progress")
                if any(process.termination is None for process in self.processes.values()):
                    raise ValueError("workspace has an active process")
            return {"files": workspace_files(self.root)}
        if op == "snapshot":
            with self.lock:
                if self.file_reads:
                    raise ValueError("workspace read in progress")
            self.close(snapshot=True)
            return {"files": workspace_files(self.root)}
        if op == "begin_file_read":
            with self.lock:
                token = request["token"]
                if self.retained:
                    raise ValueError("sandbox was already retained")
                edit = request.get("workspace_edit")
                if edit != self.workspace_edit or (edit is not None and self.edit_owner != scope):
                    raise ValueError("workspace edit in progress")
                if self.blocks_file_access(scope, allow_browser=True):
                    raise ValueError("workspace has an active process")
                if token in self.file_reads and self.file_reads[token] != scope:
                    raise ValueError("workspace read token mismatch")
                self.file_reads[token] = scope
            return {"token": token}
        if op == "end_file_read":
            with self.lock:
                token = request["token"]
                if self.file_reads.get(token) == scope:
                    del self.file_reads[token]
            return {"released": True}
        if op == "begin_workspace_edit":
            with self.lock:
                if self.closed:
                    raise ValueError("sandbox is closing")
                token = request["token"]
                if self.workspace_edit is not None and (self.workspace_edit != token or self.edit_owner != scope):
                    raise ValueError("workspace edit already in progress")
                if self.file_reads:
                    raise ValueError("workspace read in progress")
                self.workspace_edit = token
                self.edit_owner = scope
            deadline = time.monotonic() + self.workspace_edit_wait
            while True:
                with self.lock:
                    if not self.blocks_file_access(scope, allow_browser=request.get("create_only") is True):
                        return {"token": token}
                    if time.monotonic() >= deadline:
                        if self.workspace_edit == token:
                            self.workspace_edit = None
                            self.edit_owner = None
                        raise ValueError("workspace has an active process")
                time.sleep(0.05)
        if op == "end_workspace_edit":
            with self.lock:
                token = request["token"]
                if self.workspace_edit is not None and (self.workspace_edit != token or self.edit_owner != scope):
                    raise ValueError("workspace edit token mismatch")
                self.workspace_edit = None
                self.edit_owner = None
            return {"released": True}
        if op == "start":
            with self.lock:
                key = (scope["session_id"], scope["run_id"], scope["attempt_epoch"], request["request_id"])
                if key in self.requests:
                    process = self.processes.get(self.requests[key])
                    if process is None:
                        raise ValueError("command result has expired")
                    self.processes.move_to_end(process.id)
                    if process.request != {k: request.get(k) for k in process.request}:
                        raise ValueError("command request ID was reused with different input")
                else:
                    if self.closed:
                        raise ValueError("sandbox is closing")
                    if self.workspace_edit is not None:
                        raise ValueError("workspace edit in progress")
                    if self.file_reads:
                        raise ValueError("workspace read in progress")
                    if len(self.processes) >= self.max_processes:
                        expired = next((p.id for p in self.processes.values() if p.termination is not None), None)
                        if expired is None:
                            raise ValueError("sandbox command capacity exceeded")
                        # Keep the start request identity until guest teardown. Losing output must
                        # never cause a retried command to run twice.
                        del self.processes[expired]
                    # Linux parent-death signals follow the spawning thread.
                    # The launcher lives through every poll of this scope's commands.
                    if self.launcher is None:
                        self.launcher = ThreadPoolExecutor(max_workers=1, thread_name_prefix="command-launcher")
                    session_browser = request["command"] == SESSION_BROWSER_COMMAND
                    if session_browser and (
                        "environment" in scope
                        or not request.get("binary_io")
                        or not request.get("pipe_stdin")
                        or request.get("tty")
                        or request.get("retain_output")
                        or request["sandbox"].get("review_network")
                        or (request["sandbox"]["launch"].get("network") or {}).get("type") != "public"
                    ):
                        raise ValueError("invalid session browser launch")
                    if session_browser and self.session_browser and self.session_browser.termination is None:
                        process = self.session_browser
                        process.reconnect(request)
                    else:
                        process = self.launcher.submit(
                            Process,
                            request,
                            self.root,
                            self.output_root,
                            self.uid,
                            self.gid,
                            self.output_limit,
                            self.max_timeout,
                            self.expire,
                            self.pids,
                            self.targets,
                        ).result()
                        if session_browser:
                            self.session_browser = process
                    if session_browser:
                        process.limit_browser_lease(self.scope_expires_at)
                    self.processes[process.id] = process
                    self.requests[key] = process.id
        else:
            with self.lock:
                process = self.processes.get(request.get("session_id"))
                if process is None or process.scope != scope:
                    raise ValueError("unknown process session")
                self.processes.move_to_end(process.id)
            if op == "write":
                process.write(request)
            elif op == "cancel":
                process.kill()
                process.waiter.join()
            elif op != "poll":
                raise ValueError("unsupported operation")
        return process.snapshot(request)

    def close(self, *, snapshot=False):
        with self.lock:
            if snapshot and self.workspace_edit is not None:
                raise ValueError("workspace edit in progress")
            self.closed = True
            self.retained = False
            processes = set(self.processes.values())
            browser = self.session_browser
            launcher = None
            if snapshot and browser and browser.parked and browser.termination is None:
                # Keep the launcher thread that owns bubblewrap's parent-death signal.
                processes.discard(browser)
            else:
                if browser:
                    processes.add(browser)
                self.session_browser = None
                launcher, self.launcher = self.launcher, None
        for process in processes:
            process.kill()
        for process in processes:
            process.waiter.join(timeout=5)
        if launcher is not None:
            launcher.shutdown()

    def expire(self):
        with self.lock:
            self.closed = True
            if self.session_browser:
                self.session_browser.kill()
        if os.getpid() == 1 and sys.platform == "linux":
            # Signal every guest-owned process in this PID namespace, including
            # setsid/double-fork descendants. The root supervisor retains bounded
            # output for collection; guest code cannot change UID or signal root.
            try:
                subprocess.run(
                    [sys.executable, "-I", "-c", "import os,signal; os.kill(-1,signal.SIGKILL)"],
                    user=self.uid,
                    group=self.gid,
                    extra_groups=[],
                    env={"PATH": "/usr/bin:/bin"},
                    timeout=2,
                    check=True,
                )
            except BaseException:
                os._exit(124)


def workspace_files(root):
    """Return a stable business-file manifest after all writers have stopped."""
    root = pathlib.Path(root)
    result = []
    for directory, names, filenames in os.walk(root, topdown=True, followlinks=False):
        current = pathlib.Path(directory)
        if current == root:
            names[:] = [name for name in names if name not in {".home", "sources"}]
        for name in [*names, *filenames]:
            info = (current / name).lstat()
            if stat.S_ISLNK(info.st_mode) or not (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode)):
                raise ValueError("workspace contains a symlink or special file")
            if stat.S_ISREG(info.st_mode) and info.st_nlink != 1:
                raise ValueError("workspace contains a multiply-linked file")
        for name in filenames:
            path = current / name
            digest = hashlib.sha256()
            size = 0
            with path.open("rb") as file:
                while chunk := file.read(65536):
                    size += len(chunk)
                    digest.update(chunk)
            result.append({"path": path.relative_to(root).as_posix(), "size": size, "sha256": digest.hexdigest()})
    result.sort(key=lambda item: item["path"].encode("utf-8"))
    return result


def reset_directory(path, *, uid, gid, mode=None):
    """Clear attempt-local state only after the previous scope has stopped all writers."""
    path = pathlib.Path(path)
    if path.is_symlink() or (path.exists() and not path.is_dir()):
        path.unlink()
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    if os.getuid() == 0:
        # Reclaim directory ownership before clearing it. This is required for
        # sticky directories such as /tmp because the supervisor has CAP_CHOWN
        # and DAC_OVERRIDE, but deliberately does not have CAP_FOWNER.
        os.chown(path, 0, 0)
    if mode is not None:
        os.chmod(path, mode)
    for entry in path.iterdir():
        if entry.is_dir() and not entry.is_symlink():
            shutil.rmtree(entry)
        else:
            entry.unlink()
    if os.getuid() == 0:
        os.chown(path, uid, gid)


SOCKET = "/run/control/runner.sock"


def serve():
    root = pathlib.Path("/workspace")
    root.mkdir(exist_ok=True)
    # Set permissions while root still owns the directory: the runtime drops CAP_FOWNER.
    os.chmod(root, 0o755)
    os.chown(root, 1000, 1000)
    for directory in (root / "work", root / "outputs", root / ".home"):
        directory.mkdir(exist_ok=True)
        os.chown(directory, 1000, 1000)
    # Source attachments are imported by the trusted transfer helper and remain
    # read-only. The rest of /workspace is the stable writable business tree.
    (root / "sources").mkdir(exist_ok=True)
    runtime = Runtime(
        root,
        output_root=pathlib.Path("/run/output"),
        temp_root=pathlib.Path("/tmp"),
        output_limit=int(os.environ.get("OUTPUT_BYTES", "65536")),
        max_timeout=int(os.environ.get("COMMAND_TIMEOUT_MS", "1800000")),
        max_processes=int(os.environ.get("MAX_COMMANDS", "64")),
        pids=int(os.environ.get("PIDS_LIMIT", "384")),
    )
    pathlib.Path(SOCKET).parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(pathlib.Path(SOCKET).parent, 0o700)
    # Deadline enforcement survives manager/Chat loss. Exiting PID 1 terminates
    # the entire container, including setsid/double-forked guest processes.
    deadline = threading.Timer(int(os.environ.get("SANDBOX_TTL_SECONDS", "1800")), lambda: os._exit(124))
    deadline.daemon = True
    deadline.start()

    class Handler(socketserver.StreamRequestHandler):
        def handle(self):
            try:
                data = self.rfile.readline(262145)
                if len(data) > 262144:
                    raise ValueError("request too large")
                result = runtime.request(json.loads(data))
                self.wfile.write(json.dumps({"result": result}).encode() + b"\n")
            except Exception as error:
                self.wfile.write(json.dumps({"error": str(error)}).encode() + b"\n")

    with socketserver.ThreadingUnixStreamServer(SOCKET, Handler) as server:
        server.daemon_threads = True

        def stop(_signum, _frame):
            runtime.close()
            os._exit(0)

        signal.signal(signal.SIGTERM, stop)
        signal.signal(signal.SIGINT, stop)
        server.serve_forever()


def main():
    if len(sys.argv) == 1:
        serve()
    elif sys.argv[1] == "guest":
        pids = int(sys.argv[2])
        if pids:
            resource.setrlimit(resource.RLIMIT_NPROC, (pids, pids))
        resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
        if sys.argv[3] != "none":
            try:
                apply_command_seccomp(sys.argv[3])
            except Exception as error:
                print(f"sandbox hardening failed: {error}", file=sys.stderr, flush=True)
                raise SystemExit(125) from error
        os.execvp(sys.argv[4], sys.argv[4:])
    elif sys.argv[1] == "request":
        data = sys.stdin.buffer.read(262145)
        if len(data) > 262144:
            raise ValueError("request too large")
        with socket.socket(socket.AF_UNIX) as client:
            client.settimeout(20)
            client.connect(SOCKET)
            client.sendall(data + b"\n")
            with client.makefile("rb") as stream:
                sys.stdout.buffer.write(stream.readline(1048576))
    elif sys.argv[1] == "delete":
        _, name, expected_sha256 = sys.argv[1:4]
        safe_unlink(pathlib.Path("/workspace"), name, expected_sha256)
    elif sys.argv[1] in ("read", "write", "stat"):
        operation, name, limit = sys.argv[1:4]
        limit = int(limit)
        mode = sys.argv[4] if operation == "write" and len(sys.argv) > 4 else "upsert"
        expected_sha256 = sys.argv[5] if operation == "write" and len(sys.argv) > 5 else "-"
        if mode not in ("upsert", "create", "overwrite"):
            raise ValueError("invalid file write mode")
        if mode == "overwrite" and (
            len(expected_sha256) != 64 or any(c not in "0123456789abcdef" for c in expected_sha256)
        ):
            raise ValueError("conditional overwrite requires expected SHA-256")
        root = pathlib.Path("/workspace")
        if operation == "write" and (name == ".home" or name.startswith(".home/")):
            raise ValueError("imports cannot target runtime state")
        temporary = (
            str(pathlib.PurePosixPath(name).with_name(".upload-" + uuid.uuid4().hex)) if operation == "write" else None
        )
        writable_guest_file = not name.startswith("sources/")
        fd = safe_open(
            root,
            temporary or name,
            write=operation == "write",
            owner=(1000, 1000) if writable_guest_file else None,
        )
        with os.fdopen(fd, "wb" if operation == "write" else "rb") as file:
            before = os.fstat(file.fileno())
            if operation == "stat":
                size = os.fstat(file.fileno()).st_size
                if size > limit:
                    raise ValueError("file exceeds transfer limit")
                print(json.dumps({"size": size}))
                return
            source, destination = (sys.stdin.buffer, file) if operation == "write" else (file, sys.stdout.buffer)
            total = 0
            while True:
                if operation == "write":
                    header = source.read(4)
                    if len(header) != 4:
                        raise ValueError("file import ended before commit")
                    size = struct.unpack("!I", header)[0]
                    if size == 0:
                        break
                    if size > 65536:
                        raise ValueError("invalid file transfer frame")
                    chunk = source.read(size)
                    if len(chunk) != size:
                        raise ValueError("incomplete file transfer frame")
                else:
                    chunk = source.read(65536)
                    if not chunk:
                        break
                total += len(chunk)
                if total > limit:
                    raise ValueError("file exceeds transfer limit")
                destination.write(chunk)
            if operation == "write":
                file.flush()
                os.fsync(file.fileno())
                existing = None
                with suppress(FileNotFoundError):
                    existing = safe_open(root, name)
                if mode == "create" and existing is not None:
                    os.close(existing)
                    raise ValueError("file already exists; use overwrite with its current SHA-256")
                if mode == "overwrite" and existing is None:
                    raise ValueError("file does not exist; use create")
                if existing is not None:
                    try:
                        info = os.fstat(existing)
                        if mode == "overwrite" and sha256_fd(existing) != expected_sha256:
                            raise ValueError("file changed; reread it before overwriting")
                        os.fchmod(file.fileno(), stat.S_IMODE(info.st_mode))
                    finally:
                        os.close(existing)
                # sources/ stays root-owned; SDK writes under work/outputs remain
                # editable by the unprivileged guest user.
                # A failed import leaves the previous complete snapshot intact.
                if writable_guest_file:
                    os.fchown(file.fileno(), 1000, 1000)
                os.replace(root / temporary, root / name)
            if operation == "read":
                after = os.fstat(file.fileno())
                if (before.st_size, before.st_mtime_ns, before.st_ctime_ns) != (
                    after.st_size,
                    after.st_mtime_ns,
                    after.st_ctime_ns,
                ):
                    raise ValueError("file changed during export; finish writing before publication")
    else:
        raise ValueError("unsupported helper operation")


if __name__ == "__main__":
    main()
