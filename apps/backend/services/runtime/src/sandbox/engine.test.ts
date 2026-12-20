import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import test from "node:test";
import { parseEnv } from "node:util";

import { createApp } from "../bootstrap/sandbox-app.js";
import { getSandboxSettings } from "../config/sandbox.js";
import { filePath, scopeSchema } from "./contracts.js";
import { Engine, resourceName } from "./engine.js";

const scope = {
  session_id: "session",
  run_id: "run",
  attempt_epoch: "1",
  workspace_generation: "1",
};
const config = getSandboxSettings({ ENVIRONMENT: "development" });

test("local Docker example selects runc explicitly without permitting production downgrade", () => {
  const env = parseEnv(readFileSync(new URL("../../.env.sandbox.example", import.meta.url), "utf8"));
  const local = { ...env, INTERNAL_SERVICE_TOKENS: JSON.stringify({ runtime: "dev-runtime-internal-token" }) };
  assert.equal(getSandboxSettings(local).runtime, "runc");
  assert.equal(getSandboxSettings(local).memoryMiB, 2048);
  assert.equal(getSandboxSettings({ ...local, SANDBOX_MEMORY_MIB: "1024" }).memoryMiB, 1024);
  assert.equal(getSandboxSettings(local).egressGatewayUrl, "unix:///run/egress/proxy.sock");
  assert.throws(
    () =>
      getSandboxSettings({
        ...local,
        ENVIRONMENT: "production",
        INTERNAL_SERVICE_TOKENS: JSON.stringify({ runtime: "a".repeat(32) }),
      }),
    /require runsc/,
  );
});

test("session resource identity is stable while guest binding rejects stale attempt scopes", async () => {
  const engine = new Engine(config);
  engine.inspect = async () => ({
    "monorepo.sandbox": "true",
    "monorepo.sandbox.owner": resourceName(scope),
    "monorepo.sandbox.expires": String(Date.now() + 100_000),
  });
  engine.control = async (_id, input) => {
    if ((input as { scope?: typeof scope }).scope?.workspace_generation !== scope.workspace_generation) {
      throw new Error("sandbox scope is superseded by a newer workspace generation");
    }
    return { bound: true };
  };

  const next = { ...scope, run_id: "next", workspace_generation: "2" };
  assert.equal(resourceName(scope), resourceName(next));
  await engine.assertOwner(resourceName(scope), scope);
  await assert.rejects(engine.assertOwner(resourceName(scope), { ...scope, workspace_generation: "2" }), /superseded/);
  await assert.rejects(engine.assertOwner(resourceName(scope), { ...scope, session_id: "other" }), /scope mismatch/);
});

test("sandbox protocol rejects product identity fields", () => {
  for (const identityField of ["tenant_id", "workspace_id", "user_id", "conversation_id"]) {
    assert.throws(() => scopeSchema.parse({ ...scope, [identityField]: "product-identity" }));
  }
});

test("only disappearance of the requested guest is a terminal 404", async () => {
  const name = resourceName(scope);
  for (const backend of ["docker", "kubernetes"] as const) {
    const settings = { ...config, backend };
    let unavailable = false;
    const engine = new Engine(settings, async (_exe, args) => {
      if (unavailable) throw new Error("could not contact the container runtime");
      if (backend === "docker") throw new Error(`runtime command failed (1): Error: No such object: ${name}`);
      assert.ok(args.includes("--ignore-not-found"));
      return "";
    });
    const app = createApp(settings, engine);
    const snapshot = () =>
      app.request(`/sessions/${name}/snapshot`, {
        method: "POST",
        headers: {
          "X-Caller-Service": "runtime",
          "X-Internal-Token": config.runtimeToken,
          "X-Sandbox-Scope": JSON.stringify(scope),
        },
      });
    const absent = await snapshot();
    assert.equal(absent.status, 404);
    assert.deepEqual(await absent.json(), { code: "sandbox_not_found", message: `sandbox ${name} no longer exists` });
    unavailable = true;
    assert.equal((await snapshot()).status, 422);
  }
});

test("API refuses missing or foreign caller credentials, including session creation", async () => {
  const app = createApp(config);
  for (const headers of [{}, { "X-Caller-Service": "chat", "X-Internal-Token": config.runtimeToken }] as Record<
    string,
    string
  >[]) {
    const response = await app.request("/sessions", { method: "POST", headers, body: JSON.stringify(scope) });
    assert.equal(response.status, 401);
  }
});

test("Pod spec bounds compute, warm retention and finalization grace", () => {
  const kubernetes = getSandboxSettings({
    ENVIRONMENT: "development",
    SANDBOX_BACKEND: "kubernetes",
    SANDBOX_EGRESS_GATEWAY_URL: "http://sandbox-proxy:3128",
    SANDBOX_EGRESS_AUTH_SECRET: "test-sandbox-egress-auth-secret-0001",
  });
  const pod = new Engine(kubernetes).pod(
    "sandbox-test",
    {},
    {
      SANDBOX_EGRESS_GATEWAY: kubernetes.egressGatewayUrl,
      SANDBOX_EGRESS_AUTH_SECRET: kubernetes.egressAuthSecret,
    },
  );
  assert.equal(pod.spec.automountServiceAccountToken, false);
  assert.equal(pod.spec.runtimeClassName, "runsc");
  assert.equal(pod.spec.containers[0].resources.limits.memory, "2048Mi");
  assert.equal(pod.spec.containers[0].securityContext.readOnlyRootFilesystem, true);
  assert.equal(pod.spec.containers[0].securityContext.allowPrivilegeEscalation, false);
  assert.equal(pod.spec.containers[0].securityContext.procMount, "Unmasked");
  assert.deepEqual(pod.spec.containers[0].securityContext.capabilities, {
    drop: ["ALL"],
    add: ["SETUID", "SETGID", "CHOWN", "KILL", "DAC_OVERRIDE"],
  });
  assert.equal(
    pod.spec.activeDeadlineSeconds,
    config.ttlSeconds + config.warmRetentionSeconds + config.finalizationGraceSeconds,
  );
  assert.ok(pod.spec.volumes.every((v) => "emptyDir" in v));
  assert.ok(pod.spec.containers[0].volumeMounts.some((mount) => mount.mountPath === "/run/output"));
  assert.ok(pod.spec.volumes.some((volume) => volume.name === "output"));
  assert.deepEqual(
    pod.spec.containers[0].env.find((entry) => entry.name === "SANDBOX_EGRESS_GATEWAY"),
    { name: "SANDBOX_EGRESS_GATEWAY", value: "http://sandbox-proxy:3128" },
  );
  assert.deepEqual(
    pod.spec.containers[0].env.find((entry) => entry.name === "SANDBOX_EGRESS_AUTH_SECRET"),
    { name: "SANDBOX_EGRESS_AUTH_SECRET", value: "test-sandbox-egress-auth-secret-0001" },
  );
});

test("configuration fails closed for production runtime downgrade and malformed limits", () => {
  assert.throws(() => getSandboxSettings({}), /strong Runtime credential/);
  assert.throws(
    () =>
      getSandboxSettings({
        SANDBOX_RUNTIME: "runc",
        INTERNAL_SERVICE_TOKENS: JSON.stringify({ runtime: "a".repeat(32) }),
      }),
    /require runsc/,
  );
  assert.throws(() => getSandboxSettings({ ENVIRONMENT: "development", SANDBOX_MEMORY_MIB: "0" }), /positive/);
  assert.throws(() => getSandboxSettings({ SANDBOX_BACKEND: "host" }), /invalid/);
  assert.throws(
    () =>
      getSandboxSettings({
        ENVIRONMENT: "development",
        SANDBOX_BACKEND: "docker",
        SANDBOX_EGRESS_GATEWAY_URL: "http://sandbox-proxy:3128",
      }),
    /Unix socket gateway/,
  );
  assert.throws(
    () =>
      getSandboxSettings({
        ENVIRONMENT: "development",
        SANDBOX_BACKEND: "kubernetes",
        SANDBOX_EGRESS_GATEWAY_URL: "http://sandbox-proxy:65536",
      }),
    /invalid SANDBOX_EGRESS_GATEWAY_URL/,
  );
});

test("transfer paths cannot select host or parent paths", () => {
  for (const path of ["/etc/passwd", "../x", "a/../x", "a//x", "a\\x", "x\u0000"]) assert.throws(() => filePath(path));
  assert.equal(filePath("sources/file.xlsx"), "sources/file.xlsx");
});

test("expired resource reaper preserves unexpired sandboxes", async () => {
  const deleted: string[] = [];
  const engine = new Engine(config);
  engine.list = async () => [
    { name: "old", labels: { "monorepo.sandbox.expires": "1" } },
    { name: "live", labels: { "monorepo.sandbox.expires": String(Date.now() + 100000) } },
  ];
  engine.remove = async (id) => {
    deleted.push(id);
  };
  await engine.reap();
  assert.deepEqual(deleted, ["old"]);
});

test("workspace edit uses a scoped runtime fence", async () => {
  const controls: object[] = [];
  const engine = new Engine(config);
  engine.assertOwner = async () => {};
  (engine as unknown as { control(id: string, input: object): Promise<unknown> }).control = async (_id, input) => {
    controls.push(input);
    if ((input as { op: string }).op === "begin_workspace_edit") {
      return { token: (input as { token: string }).token };
    }
    return { released: true };
  };
  const acquired = await engine.acquireWorkspaceEdit("sandbox", scope, "edit-token");
  assert.deepEqual(acquired, { token: "edit-token" });
  assert.deepEqual(await engine.releaseWorkspaceEdit("sandbox", scope, acquired.token), { released: true });
  assert.deepEqual(controls, [
    { op: "begin_workspace_edit", token: "edit-token", create_only: false, scope, allow_expired: false },
    { op: "end_workspace_edit", token: "edit-token", scope, allow_expired: true },
  ]);
});

test("download holds a scope-bound guest read lease until the stream finishes", async () => {
  const controls: object[] = [];
  const events = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = Object.assign(events, {
    stdout,
    stderr,
    kill: () => true,
  });
  const engine = new Engine(
    config,
    async (_executable, args) => {
      assert.ok(args.includes("stat"));
      return JSON.stringify({ size: 3 });
    },
    (() => child) as never,
  );
  engine.assertOwner = async () => {};
  engine.control = async (_id, input) => {
    controls.push(input);
    if ((input as { op: string }).op === "begin_file_read") {
      return { token: (input as { token: string }).token };
    }
    return { released: true };
  };

  const result = await engine.download("sandbox", scope, "artifact.txt", new AbortController().signal);
  assert.equal(result.size, 3);
  assert.equal((controls[0] as { op: string }).op, "begin_file_read");
  assert.equal(controls.length, 1);

  const body = new Response(result.body).text();
  stdout.end("new");
  events.emit("close", 0);
  assert.equal(await body, "new");
  assert.equal((controls[1] as { op: string }).op, "end_file_read");
  assert.deepEqual((controls[1] as { scope: typeof scope }).scope, scope);
});

test("cancelling an unread download releases its guest read lease", async () => {
  const controls: object[] = [];
  const events = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let closed = false;
  const child = Object.assign(events, {
    stdout,
    stderr,
    kill: () => {
      if (!closed) {
        closed = true;
        stdout.destroy();
        queueMicrotask(() => events.emit("close", null, "SIGKILL"));
      }
      return true;
    },
  });
  const engine = new Engine(config, async () => JSON.stringify({ size: 3 }), (() => child) as never);
  engine.assertOwner = async () => {};
  engine.control = async (_id, input) => {
    controls.push(input);
    return (input as { op: string }).op === "begin_file_read"
      ? { token: (input as { token: string }).token }
      : { released: true };
  };

  const result = await engine.download("sandbox", scope, "artifact.txt", new AbortController().signal);
  await result.body.cancel();
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

  assert.equal(closed, true);
  assert.deepEqual(
    controls.map((control) => (control as { op: string }).op),
    ["begin_file_read", "end_file_read"],
  );
});

test("a timed-out command keeps the stopped workspace available for final snapshot", async () => {
  const engine = new Engine(config);
  engine.assertOwner = async () => {};
  engine.control = async () => ({
    session_id: "process",
    stdout: "partial",
    stderr: "",
    termination: { type: "timeout", timeout_ms: 120_000 },
    stdout_offset: 7,
    stderr_offset: 0,
    truncated: false,
  });
  engine.remove = async () => {
    assert.fail("timed-out workspace must remain until finalization");
  };

  const result = await engine.process("sandbox", scope, { op: "poll" });

  assert.deepEqual(result.termination, { type: "timeout", timeout_ms: 120_000 });
  assert.equal(result.stdout, "partial");
});

test("workspace edit API preserves the caller operation token", async () => {
  const engine = new Engine(config);
  let acquired = "";
  let released = "";
  engine.acquireWorkspaceEdit = async (_id, _scope, token) => {
    acquired = token ?? "";
    return { token: token ?? "generated" };
  };
  engine.releaseWorkspaceEdit = async (_id, _scope, token) => {
    released = token;
    return { released: true };
  };
  const app = createApp(config, engine);
  const headers = {
    "X-Caller-Service": "runtime",
    "X-Internal-Token": config.runtimeToken,
    "X-Sandbox-Scope": JSON.stringify(scope),
    "X-Sandbox-Workspace-Edit": "user-save-1",
    "Content-Type": "application/json",
  };
  const begin = await app.request("/sessions/sandbox/workspace-edits", { method: "POST", headers });
  assert.equal(begin.status, 201);
  assert.equal(acquired, "user-save-1");
  const end = await app.request("/sessions/sandbox/workspace-edits", {
    method: "DELETE",
    headers,
    body: JSON.stringify({ token: "user-save-1" }),
  });
  assert.equal(end.status, 200);
  assert.equal(released, "user-save-1");
});

test("provisioning failure removes only the resource created by that attempt", async () => {
  const labels: Record<string, string> = {};
  const removed: string[] = [];
  const engine = new Engine(config, async (_exe, args) => {
    if (args[0] === "ps") return "";
    if (args[0] === "create") {
      for (let i = 0; i < args.length; i++)
        if (args[i] === "--label") {
          const [key, value] = args[i + 1].split("=");
          labels[key] = value;
        }
      return "created";
    }
    if (args[0] === "start") throw new Error("runtime unavailable");
    if (args[0] === "inspect") return JSON.stringify(labels);
    if (args[0] === "rm") {
      removed.push(args.at(-1)!);
      return "";
    }
    throw new Error("unexpected runtime action");
  });
  await assert.rejects(engine.create(scope), /runtime unavailable/);
  assert.deepEqual(removed, [resourceName(scope)]);
});

test("host admission refuses new resources when capacity is exhausted", async () => {
  const engine = new Engine({ ...config, maxSandboxes: 1 }, async () => {
    throw new Error("must not provision");
  });
  engine.list = async () => [{ name: "busy", labels: {} }];
  await assert.rejects(engine.create(scope), /capacity exhausted/);
});

test("host admission evicts a retained guest before refusing new work", async () => {
  const removed: string[] = [];
  const engine = new Engine({ ...config, maxSandboxes: 1 }, async () => {
    throw new Error("provision attempted");
  });
  engine.list = async () => [
    { name: "retained", labels: { "monorepo.sandbox.expires": String(Date.now() + 100_000) } },
  ];
  engine.control = async () => ({ ready: false, retained: true });
  engine.remove = async (name) => {
    removed.push(name);
  };

  await assert.rejects(engine.create(scope), /provision attempted/);
  assert.deepEqual(removed, ["retained"]);
});

test("API bounds command bodies and returns backpressure instead of queueing indefinitely", async () => {
  const engine = new Engine(config);
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  engine.create = async () => {
    entered();
    await gate;
    return { id: "id", workdir: "/workspace/work", expires_at: "later" };
  };
  const app = createApp({ ...config, maxRequests: 1 }, engine);
  const headers = {
    "X-Caller-Service": "runtime",
    "X-Internal-Token": config.runtimeToken,
    "Content-Type": "application/json",
  };
  const first = app.request("/sessions", { method: "POST", headers, body: JSON.stringify(scope) });
  await started;
  const denied = await app.request("/sessions", { method: "POST", headers, body: JSON.stringify(scope) });
  assert.equal(denied.status, 503);
  release();
  assert.equal((await first).status, 201);
  const large = await app.request("/sessions", { method: "POST", headers, body: "x".repeat(1048577) });
  assert.equal(large.status, 413);
});

test("create refuses a closing existing guest", async () => {
  const engine = new Engine(config);
  const name = resourceName(scope);
  engine.list = async () => [
    {
      name,
      labels: {
        "monorepo.sandbox": "true",
        "monorepo.sandbox.owner": name,
        "monorepo.sandbox.expires": String(Date.now() + 10_000_000),
      },
    },
  ];
  engine.inspect = async () => (await engine.list())[0].labels;
  engine.control = async (_id, input) =>
    (input as { op: string }).op === "bind_scope" ? { bound: true } : { ready: false };
  await assert.rejects(engine.create(scope), /not ready/);
});

test("a newer workspace generation reuses the same healthy session guest", async () => {
  const engine = new Engine(config);
  const name = resourceName(scope);
  const controls: object[] = [];
  engine.list = async () => [
    {
      name,
      labels: {
        "monorepo.sandbox": "true",
        "monorepo.sandbox.owner": name,
        "monorepo.sandbox.expires": String(Date.now() + 10_000_000),
      },
    },
  ];
  engine.inspect = async () => (await engine.list())[0].labels;
  engine.control = async (_id, input) => {
    controls.push(input);
    return (input as { op: string }).op === "health" ? { ready: true } : { bound: true };
  };

  const session = await engine.create({ ...scope, run_id: "next", workspace_generation: "2" });

  assert.equal(session.id, name);
  assert.equal((controls[0] as { op: string }).op, "bind_scope");
  assert.equal((controls[0] as { scope: { workspace_generation: string } }).scope.workspace_generation, "2");
});

test("admission never evicts a finalizing session guest with insufficient remaining lifetime", async () => {
  const engine = new Engine(config);
  const name = resourceName(scope);
  engine.list = async () => [
    {
      name,
      labels: {
        "monorepo.sandbox": "true",
        "monorepo.sandbox.owner": name,
        "monorepo.sandbox.expires": String(Date.now() + 1_000),
      },
    },
  ];
  engine.inspect = async () => (await engine.list())[0].labels;
  engine.control = async () => ({ ready: false, retained: false });
  engine.remove = async () => assert.fail("an unretained guest may still be finalizing durable state");

  await assert.rejects(engine.create({ ...scope, workspace_generation: "2" }), /still finalizing/);
});

test("aborted admission never touches the container runtime", async () => {
  let calls = 0;
  const engine = new Engine(config, async () => {
    calls++;
    return "";
  });
  await assert.rejects(engine.create(scope, AbortSignal.abort()), { name: "AbortError" });
  assert.equal(calls, 0);
});

test("reaper removes managed resources with missing or malformed deadlines", async () => {
  const engine = new Engine(config);
  engine.list = async () => [
    { name: "missing", labels: {} as Record<string, string> },
    { name: "invalid", labels: { "monorepo.sandbox.expires": "NaN" } },
    { name: "infinite", labels: { "monorepo.sandbox.expires": "Infinity" } },
  ];
  const removed: string[] = [];
  engine.remove = async (name) => {
    removed.push(name);
  };
  await engine.reap();
  assert.deepEqual(removed.sort(), ["infinite", "invalid", "missing"]);
});
