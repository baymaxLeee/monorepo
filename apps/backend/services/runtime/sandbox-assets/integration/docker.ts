import assert from "node:assert/strict";
import { createHash, createHmac, randomInt, randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout } from "node:timers/promises";

import { serve } from "@hono/node-server";
import { createPluginSnapshot } from "@repo/agent-plugins";
import { browser } from "@repo/agent-product/cloud";
import resources from "@repo/agent-product/resources";
import { loadTestPlugins } from "@repo/agent-product/testing";
import { TurnServices } from "@repo/runtime-core/testing";

import { RuntimeSandboxClient, type SandboxProcess, type SandboxScope } from "#runtime/transport";

import { createApp } from "../../src/bootstrap/sandbox-app.js";
import { getSandboxSettings } from "../../src/config/sandbox.js";
import { RuntimeSandboxAdapter } from "../../src/infrastructure/clients/sandbox.js";
import { RunSandbox, type SandboxDependencies } from "../../src/infrastructure/host/adapters/cloud-sandbox.js";
import { command, Engine } from "../../src/sandbox/engine.js";

// This suite is separate from unit tests: missing Docker/proxy/runtime is a
// failure, never a skipped test reported as an integration pass.
const config = getSandboxSettings({
  ...process.env,
  ENVIRONMENT: "development",
  SANDBOX_RUNTIME: process.env.SANDBOX_RUNTIME ?? "runc",
  SANDBOX_BACKEND: "docker",
  SANDBOX_EGRESS_GATEWAY_URL: "unix:///run/egress/proxy.sock",
  SANDBOX_EGRESS_AUTH_SECRET: process.env.SANDBOX_EGRESS_AUTH_SECRET ?? "dev-sandbox-egress-auth-secret-0001",
  SANDBOX_TTL_SECONDS: "120",
});
test(
  "real Docker + HTTP client: isolation, file bytes, PTY, egress, deadlines, controller replacement",
  { timeout: 90000 },
  async (t) => {
    const engine = new Engine(config);
    const app = createApp(config, engine);
    const server = serve({ fetch: app.fetch, port: 0 });
    await new Promise<void>((resolve) => {
      server.once("listening", resolve);
    });
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const client = new RuntimeSandboxClient({
      baseUrl: `http://127.0.0.1:${address.port}`,
      callerService: "runtime",
      internalToken: config.runtimeToken,
    });
    const scope: SandboxScope = {
      session_id: "test",
      run_id: randomUUID(),
      attempt_epoch: "1",
      workspace_generation: "1",
    };
    let activeScope = scope;
    let processId = 0;
    const sandbox = (network = false) => ({
      attempt: 1 as const,
      launch: {
        type: "linux-seccomp" as const,
        file_system: {
          root: "read" as const,
          entries: [
            { path: "/workspace", access: "write" as const },
            { path: "/tmp", access: "write" as const },
            { path: "/workspace/sources", access: "read" as const },
            { path: "/run/control", access: "deny" as const },
            { path: "/run/egress", access: "deny" as const },
          ],
        },
        network: {
          type: "managed" as const,
          environment_id: "integration",
          endpoints: network ? [{ host: "example.com", port: 443, protocol: "https" as const }] : [],
        },
      },
      process: { process_id: ++processId, entry_id: randomUUID() },
    });
    const exitCode = (process: SandboxProcess) =>
      process.termination?.type === "exit" ? process.termination.exit_code : null;
    const startAt = performance.now();
    let id = "";
    const start = (
      script: string,
      extra: { env?: Record<string, string>; tty?: boolean; yield_time_ms?: number; timeout_ms?: number } = {},
    ) =>
      client.start(id, {
        scope: activeScope,
        command: ["/bin/bash", "-c", script],
        request_id: randomUUID(),
        workdir: "/workspace/work",
        env: {},
        tty: false,
        yield_time_ms: 1000,
        timeout_ms: 10000,
        sandbox: sandbox(),
        ...extra,
      });
    try {
      const session = await client.create(scope);
      id = session.id;
      t.diagnostic(`warm-image allocation: ${Math.round(performance.now() - startAt)}ms; runtime=${config.runtime}`);
      assert.equal((await client.create(scope)).id, id);
      await t.test("only selected Bash calls mount the pinned CLI in an offline workspace", async () => {
        const cli = resources.shared["doubaowork-i18n"].source.clis!.find((item) => item.bin === "lark-cli")!;
        const key = cli.bin + "@" + cli.version;
        const path = "/opt/plugin-clis/" + key + "/" + cli.bin;
        const hidden = "! command -v lark-cli && ! test -e " + path;
        assert.equal(exitCode(await start(hidden)), 0);
        const check = await start('test -z "$COMER_PLUGIN_CLIS" && command -v lark-cli && lark-cli --version', {
          env: { COMER_PLUGIN_CLIS: key },
          yield_time_ms: 5000,
        });
        assert.equal(exitCode(check), 0, check.stderr);
        assert.ok(check.stdout.includes(path));
        assert.ok(check.stdout.includes(cli.version));
        assert.equal(exitCode(await start(hidden)), 0);
      });
      await t.test("argv boundaries, offline helper and workspace metadata reach the real Linux executor", async () => {
        const policy = sandbox();
        policy.launch.file_system.entries.push({ path: "/workspace/work/.agents", access: "read" });
        const args = ["printf", "%s", 'argument with spaces and "$HOME"'];
        const request = {
          scope,
          env: {},
          workdir: "/workspace/work",
          tty: false,
          yield_time_ms: 5000,
          timeout_ms: 10000,
          sandbox: { ...policy, launch: { ...policy.launch, network: null } },
        };
        const exact = await client.start(id, { ...request, request_id: randomUUID(), command: args });
        assert.equal(exitCode(exact), 0, exact.stderr);
        assert.equal(exact.stdout, args[2]);
        const helper = await client.start(id, {
          ...request,
          request_id: randomUUID(),
          command: [
            "/bin/bash",
            "-c",
            'test -z "$HTTP_PROXY" && test -d .agents && ! touch .agents/probe && python3 -c "import socket; socket.socket()"',
          ],
        });
        assert.notEqual(exitCode(helper), 0);
        assert.match(helper.stderr, /Read-only file system|Permission denied/iu);
        assert.match(helper.stderr, /Operation not permitted/iu);
        const cleanup = await start("test ! -e .agents");
        assert.equal(exitCode(cleanup), 0, cleanup.stderr);
      });
      const streamed = await start("sleep 0.3; printf finished; exit 7", { yield_time_ms: 0 });
      assert.equal(streamed.termination, null);
      const terminal = await client.write(id, streamed.session_id, {
        scope,
        request_id: randomUUID(),
        chars: "",
        stdout_offset: 0,
        stderr_offset: 0,
        yield_time_ms: 5000,
      });
      assert.equal(exitCode(terminal), 7, terminal.stderr);
      assert.equal(terminal.stdout, "finished");
      const workspace = await start(
        "stat -c '%u:%g:%a' /workspace; printf '# Test document\\n' > /workspace/test.md; printf '<!doctype html><title>Test</title>' > /workspace/test.html",
      );
      assert.equal(exitCode(workspace), 0, workspace.stderr);
      assert.equal(workspace.stdout.trim(), "1000:1000:755");
      const markdown = await client.download(id, scope, "test.md");
      assert.equal(await new Response(markdown).text(), "# Test document\n");
      const edit = await client.acquireWorkspaceEdit(id, scope, randomUUID());
      try {
        await assert.rejects(client.download(id, scope, "test.md"));
        const previous = await client.download(id, scope, "test.md", undefined, edit.token);
        assert.equal(await new Response(previous).text(), "# Test document\n");
        await client.upload(id, scope, "test.md", new Blob(["edited"]).stream(), undefined, edit.token);
      } finally {
        await client.releaseWorkspaceEdit(id, scope, edit.token);
      }
      assert.equal(await new Response(await client.download(id, scope, "test.md")).text(), "edited");
      const html = await client.download(id, scope, "test.html");
      assert.equal(await new Response(html).text(), "<!doctype html><title>Test</title>");
      const capabilities = await start("grep -E '^Cap(Eff|Prm|Amb):' /proc/self/status");
      assert.equal(exitCode(capabilities), 0, capabilities.stderr);
      assert.equal(capabilities.stdout.trim().split("\n").length, 3);
      for (const line of capabilities.stdout.trim().split("\n")) assert.match(line, /:\s+0+$/);
      await client.upload(id, scope, "nested/restored.md", new Blob(["restored"]).stream());
      const restored = await start("cat /workspace/nested/restored.md; test -w /workspace/nested/restored.md");
      assert.equal(exitCode(restored), 0, restored.stderr);
      assert.equal(restored.stdout, "restored");
      const binary = Uint8Array.from([0, 255, 1, 128, 10, 13, 0]);
      await client.upload(id, scope, "sources/test.bin", new Blob([binary]).stream());
      const result = await start(
        "cp ../sources/test.bin ../outputs/copy.bin; python3 -c 'import os; print(os.getuid())'; node --version; curl --version | head -1; test ! -w /workspace/sources; test ! -r /run/control/runner.sock",
      );
      assert.equal(exitCode(result), 0, result.stderr);
      assert.match(result.stdout, /1000/);
      const body = await client.download(id, scope, "outputs/copy.bin");
      assert.deepEqual(new Uint8Array(await new Response(body).arrayBuffer()), binary);
      assert.equal(exitCode(await start("echo secret > x; ln -s /etc/passwd ../outputs/escape")), 0);
      await assert.rejects(client.download(id, scope, "outputs/escape"));
      await assert.rejects(
        client.start(id, {
          scope: { ...scope, run_id: "other" },
          request_id: "foreign",
          command: ["/bin/bash", "-c", "true"],
          workdir: "/workspace/work",
          env: {},
          tty: false,
          yield_time_ms: 0,
          timeout_ms: 1000,
          sandbox: sandbox(),
        }),
      );
      const request = {
        scope,
        request_id: "once",
        command: ["/bin/bash", "-c", "echo once >> once"],
        workdir: "/workspace/work",
        env: {},
        tty: false,
        yield_time_ms: 1000,
        timeout_ms: 1000,
        sandbox: sandbox(),
      };
      await client.start(id, request);
      await client.start(id, request);
      assert.equal((await start("wc -l < once")).stdout.trim(), "1");
      const pending = await start("read line; printf 'got:%s' \"$line\"", { tty: true, yield_time_ms: 0 });
      assert.equal(pending.termination, null);
      const continued = await client.write(id, pending.session_id, {
        scope,
        request_id: "stdin",
        chars: "hello\n",
        stdout_offset: 0,
        stderr_offset: 0,
        yield_time_ms: 1000,
      });
      assert.match(continued.stdout, /got:hello/);
      assert.equal(exitCode(continued), 0);
      const pipe = await client.start(id, {
        ...request,
        command: ["/bin/bash", "-c", "cat"],
        request_id: randomUUID(),
        sandbox: sandbox(),
        binary_io: true,
        pipe_stdin: true,
        yield_time_ms: 0,
        timeout_ms: 10000,
      });
      await client.write(id, pipe.session_id, {
        scope,
        request_id: randomUUID(),
        chars: "",
        stdin_base64: Buffer.from(binary).toString("base64"),
        stdout_offset: 0,
        stderr_offset: 0,
        yield_time_ms: 0,
      });
      const echoed = await client.write(id, pipe.session_id, {
        scope,
        request_id: randomUUID(),
        chars: "",
        close_stdin: true,
        stdout_offset: 0,
        stderr_offset: 0,
        yield_time_ms: 1000,
      });
      assert.equal(exitCode(echoed), 0);
      assert.deepEqual(Buffer.from(echoed.stdout, "base64"), Buffer.from(binary));
      await t.test("the public proxy authorizes consecutive HTTP resources from the same client", async () => {
        const policy = sandbox();
        const resources = await client.start(id, {
          ...request,
          request_id: randomUUID(),
          command: [
            "curl",
            "-fsS",
            "--max-time",
            "10",
            "-w",
            "%{http_code}",
            "-o",
            "/dev/null",
            "http://example.com/",
            "-o",
            "/dev/null",
            "http://example.com/?resource",
          ],
          sandbox: {
            ...policy,
            launch: { ...policy.launch, network: { type: "public", environment_id: "integration" } },
          },
          yield_time_ms: 10_000,
          timeout_ms: 20_000,
        });
        assert.equal(exitCode(resources), 0, resources.stderr);
        assert.equal(resources.stdout, "200200");
      });
      await t.test("live HTTP and CONNECT decisions release only the original cloud connection", async () => {
        for (const [protocol, allow] of [
          ["https", false],
          ["https", true],
          ["http", true],
        ] as const) {
          const marker = "review-" + randomUUID();
          const pending = await client.start(id, {
            scope,
            request_id: randomUUID(),
            env: {},
            workdir: "/workspace/work",
            tty: false,
            command: [
              "/bin/bash",
              "-c",
              `echo once >> ${marker}; curl -fsS --max-time 15 ${protocol}://example.com -o /dev/null -w '%{http_code}'`,
            ],
            yield_time_ms: 10_000,
            timeout_ms: 20_000,
            sandbox: { ...sandbox(), review_network: true },
          });
          assert.equal(pending.termination, null, pending.stderr);
          const review = pending.network_review;
          assert.ok(review, "the actual CONNECT must wait for a decision");
          assert.deepEqual(
            [review.host, review.port, review.protocol],
            ["example.com", protocol === "https" ? 443 : 80, protocol],
          );
          const response = {
            scope,
            request_id: randomUUID(),
            chars: "",
            yield_time_ms: 10_000,
            stdout_offset: pending.stdout_offset,
            stderr_offset: pending.stderr_offset,
            network_decision: { id: review.id, allow },
          };
          let result = await client.write(id, pending.session_id, response);
          while (!result.termination) {
            assert.equal(result.network_review, undefined, "the original decision released the connection");
            result = await client.write(id, pending.session_id, response);
          }
          if (allow) {
            assert.equal(exitCode(result), 0, result.stderr);
            assert.equal(result.stdout, "200");
          } else assert.equal(result.termination?.type, "sandbox-violation");
          assert.deepEqual(await client.write(id, pending.session_id, response), result);
          assert.equal((await start(`cat ${marker}`)).stdout, "once\n");
        }

        const parallel = await client.start(id, {
          scope,
          request_id: randomUUID(),
          env: {},
          workdir: "/workspace/work",
          tty: false,
          command: [
            "/bin/bash",
            "-c",
            "curl -fsS --max-time 15 https://example.com -o /dev/null -w 200 & " +
              "curl -fsS --max-time 15 https://example.com -o /dev/null -w 200 & wait",
          ],
          yield_time_ms: 10_000,
          timeout_ms: 20_000,
          sandbox: { ...sandbox(), review_network: true },
        });
        const sharedReview = parallel.network_review;
        assert.ok(sharedReview, "parallel exact-endpoint sockets must expose one review");
        const sharedDecision = {
          scope,
          request_id: randomUUID(),
          chars: "",
          yield_time_ms: 10_000,
          stdout_offset: parallel.stdout_offset,
          stderr_offset: parallel.stderr_offset,
          network_decision: { id: sharedReview.id, allow: true },
        };
        let parallelResult = await client.write(id, parallel.session_id, sharedDecision);
        while (!parallelResult.termination) {
          assert.equal(parallelResult.network_review, undefined, "parallel sockets must share the original decision");
          parallelResult = await client.write(id, parallel.session_id, sharedDecision);
        }
        assert.equal(exitCode(parallelResult), 0, parallelResult.stderr);
        assert.equal(parallelResult.stdout, "200200");
      });
      const denied = await start("curl -fsS --max-time 5 http://169.254.169.254/latest/meta-data", {
        yield_time_ms: 10000,
      });
      assert.notEqual(denied.termination, null);
      const bypass = await start("curl --noproxy '*' -fsS --max-time 2 http://1.1.1.1", { yield_time_ms: 10000 });
      assert.notEqual(bypass.termination, null);
      // A new controller has no in-memory session state; the same Pod/container
      // remains usable and has the expected original file bytes.
      const replacement = new Engine(config);
      const alive = await replacement.process(id, scope, {
        op: "start",
        request_id: "replacement",
        command: ["/bin/bash", "-c", "cat x"],
        workdir: "/workspace/work",
        env: {},
        tty: false,
        yield_time_ms: 1000,
        timeout_ms: 1000,
        sandbox: sandbox(),
      });
      assert.equal(alive.stdout, "secret\n");
      await start(
        'python3 -c \'import os,time; p=os.fork(); os.setsid() if p==0 else None; open("escaped.pid","w").write(str(os.getpid())) if p==0 else None; time.sleep(60)\'',
        { yield_time_ms: 0, timeout_ms: 500 },
      );
      await setTimeout(1200);
      // No poll or controller action triggers timeout cleanup. Inspect from the
      // trusted side: all guest processes must already be gone or zombies.
      const survivors = await command("docker", [
        "exec",
        id,
        "python3",
        "-I",
        "-c",
        "import pathlib; live=[]\nfor p in pathlib.Path('/proc').glob('[0-9]*/status'):\n try:\n  s=p.read_text(); live += [str(p)] if 'Uid:\\t1000\\t' in s and 'State:\\tZ' not in s else []\n except FileNotFoundError: pass\nprint(live)",
      ]);
      assert.equal(survivors.trim(), "[]");
      assert.equal((await start("printf still-usable")).stdout, "still-usable");
      assert.equal(
        exitCode(await start("mkdir -p /tmp/node-compile-cache; printf stale > /tmp/node-compile-cache/stale")),
        0,
      );
      assert.equal(exitCode(await start("rm ../outputs/escape")), 0);
      await client.snapshot(id, scope);
      await client.retain(id, scope);
      activeScope = {
        ...scope,
        run_id: randomUUID(),
        attempt_epoch: "2",
        workspace_generation: "2",
      };
      assert.equal((await client.create(activeScope)).id, id);
      const rebound = await start(
        'test "$(stat -c %u /tmp)" -ne 1000; stat -c %a /tmp; test ! -e /tmp/node-compile-cache/stale; cat /workspace/work/x',
      );
      assert.equal(exitCode(rebound), 0, rebound.stderr);
      assert.equal(rebound.stdout, "1777\nsecret\n");
    } finally {
      if (id) await client.destroy(activeScope);
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      assert.ok(!(await engine.list()).some((resource) => resource.name === id));
    }
  },
);

test("deployed egress modes apply to environment HTTP clients and always protect metadata", async (t) => {
  const image = process.env.SANDBOX_EGRESS_GATEWAY_IMAGE ?? "local/sandbox-proxy:latest";
  const authSecret = "test-sandbox-egress-auth-secret-0001";
  const token = (url: string) => {
    const parsed = new URL(url);
    const protocol = parsed.protocol === "https:" ? "https" : "http";
    const port = Number(parsed.port || (protocol === "https" ? 443 : 80));
    const payload = `${Math.floor(Date.now() / 1000) + 60}\n${protocol}\n${parsed.hostname}\n${port}`;
    const encoded = Buffer.from(payload).toString("base64url");
    return `${encoded}.${createHmac("sha256", authSecret).update(payload).digest("hex")}`;
  };
  for (const { mode, isolated } of [
    { mode: "disabled", isolated: true },
    { mode: "public", isolated: true },
    { mode: "public", isolated: false },
  ]) {
    await t.test(isolated ? `${mode} without an upstream route` : mode, async () => {
      const name = `sandbox-policy-test-${randomUUID()}`;
      await command("docker", [
        "run",
        "-d",
        "--name",
        name,
        ...(isolated ? ["--network", "none"] : []),
        "--read-only",
        "--tmpfs",
        "/run",
        "--tmpfs",
        "/tmp",
        "-e",
        `SANDBOX_EGRESS_MODE=${mode}`,
        "-e",
        `SANDBOX_EGRESS_AUTH_SECRET=${authSecret}`,
        image,
      ]);
      try {
        // Wait for Squid itself, then check both HTTP and HTTPS policy decisions.
        await command("docker", [
          "exec",
          name,
          "bash",
          "-ec",
          "for attempt in {1..100}; do if (: >/dev/tcp/127.0.0.1/3128) 2>/dev/null; then exit 0; fi; sleep .1; done; exit 1",
        ]);
        const curl = (url: string, grant = url) =>
          command("docker", [
            "run",
            "--rm",
            "--network",
            `container:${name}`,
            "-e",
            "https_proxy=http://127.0.0.1:3128",
            "-e",
            "http_proxy=http://127.0.0.1:3128",
            "-e",
            "ftp_proxy=http://127.0.0.1:3128",
            "--entrypoint",
            "curl",
            config.image,
            "-fsS",
            "--proxy-header",
            `X-Sandbox-Endpoint-Authorization: ${token(grant)}`,
            "--max-time",
            "10",
            "-o",
            "/dev/null",
            url,
          ]);
        await assert.rejects(curl("http://169.254.169.254/"), /requested URL returned error: 403/i);
        if (!isolated) {
          await Promise.all([curl("https://example.org"), curl("https://example.com")]);
          return;
        }
        if (mode === "disabled") await assert.rejects(curl("https://example.org"), /403/);
        // With no network, an authorized dial reaches Squid's connect failure (503).
        // A policy denial is 403. No traffic can reach the literal IP or arbitrary ports.
        const port = randomInt(1024, 65535);
        await assert.rejects(curl(`ftp://1.1.1.1:${port}/`, `http://1.1.1.1:${port}/`), /403/);
        for (const scheme of ["http", "https"]) {
          const url = `${scheme}://1.1.1.1:${port}/`;
          await assert.rejects(curl(url, `${scheme}://1.1.1.1:${port + 1}/`), /403/);
          await assert.rejects(curl(`${scheme}://10.0.0.1:${port}/`), /403/);
          await assert.rejects(curl(url), mode === "disabled" ? /403/ : /503/);
        }
      } finally {
        await command("docker", ["rm", "-f", name]);
      }
    });
  }
  await assert.rejects(
    command("docker", [
      "run",
      "--rm",
      "-e",
      `SANDBOX_EGRESS_AUTH_SECRET=${authSecret}`,
      "-e",
      "SANDBOX_EGRESS_MODE=unknown",
      image,
    ]),
    /Invalid SANDBOX_EGRESS/,
  );
});

test(
  "browser extension preserves the owner page across turns and isolates private browsing inside the Docker guest",
  { timeout: 120000 },
  async () => {
    const engine = new Engine(config);
    const server = serve({ fetch: createApp(config, engine).fetch, port: 0 });
    await new Promise<void>((resolve) => {
      server.once("listening", resolve);
    });
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const client = new RuntimeSandboxAdapter(
      new RuntimeSandboxClient({
        baseUrl: "http://127.0.0.1:" + address.port,
        callerService: "runtime",
        internalToken: config.runtimeToken,
      }),
    );
    let scope = { session_id: randomUUID(), run_id: randomUUID(), attempt_epoch: "1", workspace_generation: "1" };
    const unexpected = (): never => {
      throw new Error("Unexpected existing file operation");
    };
    const captures: Buffer[] = [];
    const openTurn = async (scope: SandboxScope) => {
      const lifetime = new AbortController();
      const services = new TurnServices();
      const run = new RunSandbox(
        { sessionId: scope.session_id, runId: scope.run_id, attemptEpoch: scope.attempt_epoch },
        {
          sandbox: () => client,
          files: async () => [],
          childFiles: async () => [],
          asset: () => ({
            content: unexpected,
            appendRevision: unexpected,
            prepareClaim: unexpected,
            activateClaim: unexpected,
            async upload({ filename, mediaType, body }) {
              const bytes = Buffer.from(await new Response(body).arrayBuffer());
              captures.push(bytes);
              return {
                assetId: randomUUID(),
                revisionId: randomUUID(),
                filename,
                mediaType,
                sizeBytes: bytes.length,
                sha256: createHash("sha256").update(bytes).digest("hex"),
              };
            },
          }),
          checkout: async () => [],
          recordCheckout: unexpected,
          publish: async (input) => {
            assert.equal(input.publication?.artifactIndex, 0);
            assert.equal(input.publication?.callId, input.workspaceEffect?.callId);
            assert.equal(input.mediaType, "image/png");
            const now = new Date().toISOString();
            return {
              id: randomUUID().replaceAll("-", ""),
              session_id: scope.session_id,
              filename: input.filename,
              workspace_path: input.workspacePath,
              workspace_state: "live",
              path_generation: 1,
              title: input.filename,
              mime_type: input.mediaType,
              size: input.sizeBytes,
              asset_id: input.assetId,
              revision_id: input.revisionId,
              sha256: input.sha256,
              editable: false,
              edit_max_bytes: 2097152,
              etag: '"11111111111111111111111111111111"',
              last_writer: { type: "agent", id: scope.run_id },
              created_at: now,
              updated_at: now,
            };
          },
          update: unexpected,
          delete: unexpected,
          execution: {
            restoring: async () => scope,
            active: async () => {},
            finalizing: async () => "detached",
            releasing: async () => {},
            released: async () => {},
            finalizationFailed: async () => {},
          },
        } satisfies SandboxDependencies,
        lifetime.signal,
        undefined,
        services.processes,
      );
      const snapshot = createPluginSnapshot([browser]);
      const pluginSet = await loadTestPlugins(snapshot, {
        signal: lifetime.signal,
        extensions: [
          browser.mount(() => ({
            start: (signal, options) => run.startBrowser(signal, options),
            uploadFiles: (files, signal) => run.browserUploads(files, signal),
            publishScreenshot: (input, signal) => run.publishScreenshot(input, signal),
          })),
        ],
      });
      const call = async (name: string, input: Record<string, unknown> = {}) => {
        const tool =
          name === "workflow"
            ? pluginSet.workflow.tool
            : pluginSet.manifests.find((item) => item.name === "browser__" + name)?.tool;
        assert.ok(tool?.execute);
        const result = (await tool.execute(input as never, {
          toolCallId: randomUUID(),
          abortSignal: lifetime.signal,
          messages: [],
          context: undefined,
        })) as { status: string; data: Record<string, unknown> };
        assert.equal(result.status, "completed", JSON.stringify(result).slice(0, 500));
        return result.data;
      };
      return { run, call, pluginSet, lifetime, services };
    };
    let turn = await openTurn(scope);
    try {
      const url = "https://example.com/";
      assert.equal(turn.run.attached, false);
      await turn.call("open", { url });
      const { id } = await turn.run.ensure();
      const probe =
        'document.cookie.includes("fixture=yes") && sessionStorage.fixture === "login" && window.draft === "unsaved"';
      await turn.call("eval", {
        script:
          'document.cookie="fixture=yes; SameSite=Strict"; sessionStorage.fixture="login"; window.draft="unsaved"',
      });
      // Exercise a server-side request rejection while an unsaved page is live.
      const find = turn.pluginSet.manifests.find((item) => item.name === "browser__find")!.tool!;
      const invalid = await find.execute!({ locator: "role", name: "Save", action: "click" } as never, {
        toolCallId: randomUUID(),
        messages: [],
        context: undefined,
      });
      assert.match(JSON.stringify(invalid), /value must be a string/);
      assert.equal((await turn.call("eval", { script: probe })).result, true);
      const same = await turn.call("open", { url });
      assert.equal(same.reusedTab, true);
      assert.ok(same.observation);
      assert.equal((await turn.call("eval", { script: probe })).result, true);
      const next = async (generation: string) => {
        await turn.services.close();
        await turn.pluginSet.dispose();
        await turn.run.dispose();
        await client.terminateAllProcesses(id, scope);
        const snapshot = await client.snapshot(id, scope);
        assert.deepEqual(snapshot.files, []);
        await client.retain(id, scope);
        scope = { ...scope, run_id: randomUUID(), workspace_generation: generation };
        turn = await openTurn(scope);
        assert.equal((await turn.run.ensure()).id, id);
      };
      await next("2");
      assert.equal((await turn.call("open", { url, observe: true })).reusedTab, true);
      assert.equal((await turn.call("eval", { script: probe })).result, true);
      await next("3");
      await turn.call("open_isolated", { url });
      assert.equal(
        (
          await turn.call("eval", {
            script: '!document.cookie.includes("fixture=yes") && !sessionStorage.fixture && !window.draft',
          })
        ).result,
        true,
      );
      await next("4");
      const { run, call, lifetime } = turn;
      await run.writeTextFile({ path: "fixture.txt", content: "upload fixture" });
      await call("open", { url });
      assert.equal((await call("eval", { script: probe })).result, true);
      assert.match(String((await call("get_title")).title), /Example Domain/i);
      assert.match(String((await call("snapshot")).snapshot), /Learn more/i);
      const shot = await call("screenshot");
      assert.match(
        (shot.files as { workspace_path: string }[])[0]!.workspace_path,
        /^\/workspace\/work\/screenshots\/screenshot-.*\.png$/u,
      );
      assert.doesNotMatch(JSON.stringify(shot), /iVBOR/);
      assert.match(captures[0]!.toString("base64"), /^iVBOR/);
      // Exercise paging through multiple control replies without altering the external page.
      await call("tab_new");
      await call("eval", { script: "document.body.innerHTML = '<input type=\"file\">'" });
      await assert.rejects(run.browserUploads(["/workspace/.home/private"], lifetime.signal), /workspace file/u);
      await call("upload", { selector: "input", files: ["fixture.txt"] });
      const uploaded = await call("eval", { script: 'document.querySelector("input").files[0].text()' });
      assert.equal(uploaded.result, "upload fixture");
      await call("eval", {
        script: `(() => {
          const button = document.body.appendChild(document.createElement("button"));
          button.textContent = "Count";
          let clicks = 0;
          button.onclick = () => { button.textContent = "Count " + ++clicks; };
        })()`,
      });
      const program = await call("workflow", {
        js: `const selector = "button";
          if ((await tools.browser__get_count({selector})).count !== 1) return null;
          await tools.browser__click({selector});
          const {text} = await tools.browser__get_text({selector});
          const {width} = await tools.browser__get_box({selector});
          return {text, visible: width > 0};`,
      });
      assert.deepEqual(program.steps, [
        "browser__get_count",
        "browser__click",
        "browser__get_text",
        "browser__get_box",
      ]);
      assert.deepEqual(program.result, { text: "Count 1", visible: true });
      await call("eval", {
        script: `(() => {
          const canvas = document.body.appendChild(document.createElement("canvas"));
          canvas.width = 600;
          canvas.height = 400;
          const ctx = canvas.getContext("2d");
          const pixels = ctx.createImageData(600, 400);
          for (let i = 0; i < pixels.data.length; i++)
            pixels.data[i] = i % 4 === 3 ? 255 : Math.random() * 256;
          ctx.putImageData(pixels, 0, 0);
        })()`,
      });
      await call("screenshot");
      assert.equal(captures.length, 2);
      assert.ok(captures[1]!.length > 384 * 1024);
      assert.equal(captures[1]!.subarray(-8, -4).toString(), "IEND");
      await call("close");
      await run.writeTextFile({ path: "after-close.txt", content: "browser released the workspace" });
      await call("tab_new");
      const pending = call("wait_ms", { ms: 30000 });
      await setTimeout(250);
      lifetime.abort();
      await assert.rejects(pending, /abort|cancel/iu);
    } finally {
      try {
        await turn.services.close();
        await turn.pluginSet.dispose();
      } finally {
        try {
          await turn.run.dispose();
          await client.destroy(scope);
        } finally {
          server.close();
        }
      }
    }
  },
);
