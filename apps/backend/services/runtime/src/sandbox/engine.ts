import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import type { SandboxSettings } from "../config/sandbox.js";
import { filePath, processSchema, workspaceSnapshotSchema, type Scope } from "./contracts.js";

const LABEL = "monorepo.sandbox";
const HELPER = ["python3", "/opt/sandbox/runner.py"];
type FileReadProcess = ReturnType<typeof spawn> & {
  stdout: NonNullable<ReturnType<typeof spawn>["stdout"]>;
  stderr: NonNullable<ReturnType<typeof spawn>["stderr"]>;
};
export function resourceName(scope: Pick<Scope, "session_id" | "environment">): string {
  const values = [scope.environment?.session_id ?? scope.session_id];
  return `sandbox-${createHash("sha256").update(JSON.stringify(values)).digest("hex").slice(0, 40)}`;
}

export async function command(
  executable: string,
  args: string[],
  input?: string,
  signal?: AbortSignal,
): Promise<string> {
  const child = spawn(executable, args, {
    stdio: ["pipe", "pipe", "pipe"],
    signal,
    timeout: 30000,
    killSignal: "SIGKILL",
  });
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  let size = 0;
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    for (const [stream, buffer] of [
      [child.stdout, out],
      [child.stderr, err],
    ] as const) {
      stream.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 2_097_152) {
          child.kill("SIGKILL");
          reject(new Error("runtime control output exceeded limit"));
        } else buffer.push(chunk);
      });
    }
    child.stdin.on("error", () => {});
    child.stdin.end(input);
    child.on("close", (code) =>
      code === 0
        ? resolve(Buffer.concat(out).toString())
        : reject(new Error(`runtime command failed (${code}): ${Buffer.concat(err).toString().slice(0, 1000)}`)),
    );
  });
}

export class SandboxNotFoundError extends Error {}
export class SandboxScopeSupersededError extends Error {}

export class Engine {
  constructor(
    readonly config: SandboxSettings,
    readonly execute = command,
    readonly spawnProcess = spawn,
  ) {}
  private creationTail: Promise<unknown> = Promise.resolve();
  private async admittedCreate(scope: Scope, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (scope.environment) {
      const id = resourceName(scope);
      await this.assertOwner(id, scope.environment);
      return this.bind(id, scope);
    }
    const resources = await this.list();
    signal?.throwIfAborted();
    const existing = resources.find((resource) => resource.name === resourceName(scope));
    if (existing) {
      let resourceExpires: number;
      try {
        resourceExpires = await this.assertResourceOwner(existing.name, scope);
      } catch (error) {
        if (!(error instanceof Error && /expired or missing deadline/u.test(error.message))) throw error;
        await this.remove(existing.name);
        return this.provision(scope, signal);
      }
      const requiredLifetime = (this.config.ttlSeconds + this.config.finalizationGraceSeconds) * 1000;
      if (resourceExpires - Date.now() >= requiredLifetime) return this.bind(existing.name, scope);
      const health = (await this.control(existing.name, { op: "health" })) as { retained?: boolean };
      if (health.retained !== true) {
        throw new Error("previous sandbox generation is still finalizing; try a later run");
      }
      await this.remove(existing.name);
      return this.provision(scope, signal);
    }
    if (resources.length >= this.config.maxSandboxes) {
      const retained = (
        await Promise.all(
          resources.map(async (resource) => {
            try {
              const health = (await this.control(resource.name, { op: "health" })) as { retained?: boolean };
              return health.retained === true ? resource : null;
            } catch {
              return null;
            }
          }),
        )
      )
        .filter((resource) => resource !== null)
        .sort(
          (left, right) =>
            Number(left.labels[`${LABEL}.expires`] ?? Number.POSITIVE_INFINITY) -
            Number(right.labels[`${LABEL}.expires`] ?? Number.POSITIVE_INFINITY),
        );
      const reclaim = retained[0];
      if (!reclaim) throw new Error("sandbox capacity exhausted; try a later run");
      await this.remove(reclaim.name);
    }
    return this.provision(scope, signal);
  }
  create(scope: Scope, signal?: AbortSignal) {
    // Docker has one controller per daemon. Serialize host admission; Kubernetes
    // additionally enforces a namespace ResourceQuota across controller replicas.
    const pending = this.creationTail.then(() => this.admittedCreate(scope, signal));
    this.creationTail = pending.catch(() => {});
    return pending;
  }
  private get executable() {
    return this.config.backend === "docker" ? "docker" : "kubectl";
  }
  private get prefix() {
    return this.config.backend === "docker" ? [] : ["--namespace", this.config.namespace];
  }
  private call(args: string[], input?: string, signal?: AbortSignal) {
    return this.execute(this.executable, [...this.prefix, ...args], input, signal);
  }
  async ready() {
    if (this.config.backend === "docker") {
      const runtimes = JSON.parse(await this.call(["info", "--format", "{{json .Runtimes}}"]));
      if (!(this.config.runtime in runtimes)) throw new Error("configured sandbox runtime unavailable");
      await this.call(["image", "inspect", this.config.image]);
      if (this.config.egressGatewayUrl) await this.call(["volume", "inspect", this.config.egressSocketVolume]);
    } else {
      await this.call(["get", "networkpolicy", "default-deny"]);
      await this.call(["get", "ciliumnetworkpolicy", "sandbox-guest-boundary"]);
      await this.list();
    }
  }
  async inspect(name: string): Promise<Record<string, string>> {
    let value: string;
    if (this.config.backend === "docker") {
      try {
        value = await this.call(["inspect", "--format", "{{json .Config.Labels}}", name]);
      } catch (error) {
        const missing =
          error instanceof Error && /no such (?:container|object): ([^\s]+)$/iu.exec(error.message.trim());
        if (missing && missing[1] === name)
          throw new SandboxNotFoundError(`sandbox ${name} no longer exists`, { cause: error });
        throw error;
      }
    } else {
      value = await this.call(["get", "pod", name, "--ignore-not-found", "-o", "jsonpath={.metadata.labels}"]);
      if (!value.trim()) throw new SandboxNotFoundError(`sandbox ${name} no longer exists`);
    }
    return JSON.parse(value) as Record<string, string>;
  }
  private async assertResourceOwner(id: string, scope: Pick<Scope, "session_id" | "environment">): Promise<number> {
    if (id !== resourceName(scope)) throw new Error("sandbox scope mismatch");
    const labels = await this.inspect(id);
    if (labels[LABEL] !== "true" || labels[`${LABEL}.owner`] !== id) throw new Error("sandbox ownership mismatch");
    const expires = Number(labels[`${LABEL}.expires`]);
    if (!Number.isSafeInteger(expires) || expires <= Date.now()) throw new Error("sandbox expired or missing deadline");
    return expires;
  }
  async assertOwner(id: string, scope: Scope, lifetime: "compute" | "resource" = "compute"): Promise<void> {
    await this.assertResourceOwner(id, scope);
    try {
      await this.control(id, { op: "assert_scope", scope, allow_expired: lifetime === "resource" });
    } catch (error) {
      if (error instanceof Error && /sandbox scope (?:is )?superseded|workspace generation/iu.test(error.message)) {
        throw new SandboxScopeSupersededError("sandbox scope was superseded", { cause: error });
      }
      throw error;
    }
  }
  private async scopedControl(id: string, scope: Scope, input: object, lifetime: "compute" | "resource" = "compute") {
    await this.assertOwner(id, scope, lifetime);
    try {
      return await this.control(id, { ...input, scope, allow_expired: lifetime === "resource" });
    } catch (error) {
      if (error instanceof Error && /sandbox scope (?:is )?superseded|workspace generation/iu.test(error.message)) {
        throw new SandboxScopeSupersededError("sandbox scope was superseded", { cause: error });
      }
      throw error;
    }
  }
  private execArgs(name: string, helperArgs: string[], interactive = false): string[] {
    return this.config.backend === "docker"
      ? ["exec", ...(interactive ? ["-i"] : []), "--user", "0", name, ...HELPER, ...helperArgs]
      : ["exec", ...(interactive ? ["-i"] : []), name, "--", ...HELPER, ...helperArgs];
  }
  private async provision(scope: Scope, signal?: AbortSignal) {
    const name = resourceName(scope);
    const computeExpires = Date.now() + this.config.ttlSeconds * 1000;
    const expires = computeExpires + (this.config.warmRetentionSeconds + this.config.finalizationGraceSeconds) * 1000;
    const attempt = randomUUID();
    const labels = {
      [LABEL]: "true",
      [`${LABEL}.owner`]: name,
      [`${LABEL}.compute-expires`]: String(computeExpires),
      [`${LABEL}.expires`]: String(expires),
      [`${LABEL}.attempt`]: attempt,
    };
    const env = {
      OUTPUT_BYTES: String(this.config.outputBytes),
      COMMAND_TIMEOUT_MS: String(this.config.commandTimeoutMs),
      MAX_COMMANDS: String(this.config.maxCommands),
      PIDS_LIMIT: String(this.config.pids),
      SANDBOX_TTL_SECONDS: String(
        this.config.ttlSeconds + this.config.warmRetentionSeconds + this.config.finalizationGraceSeconds,
      ),
      ...(this.config.egressGatewayUrl ? { SANDBOX_EGRESS_GATEWAY: this.config.egressGatewayUrl } : {}),
      ...(this.config.egressGatewayUrl ? { SANDBOX_EGRESS_AUTH_SECRET: this.config.egressAuthSecret } : {}),
    };
    // A run has one lazy, single-flight create in Chat. A colliding resource must
    // never be replaced or adopted following an ambiguous provisioning response.
    try {
      if (this.config.backend === "docker") {
        if (this.config.egressGatewayUrl) await this.call(["volume", "inspect", this.config.egressSocketVolume]);
        await this.call([
          "create",
          "--name",
          name,
          "--rm",
          "--pull",
          "never",
          "--runtime",
          this.config.runtime,
          "--network",
          "none",
          "--read-only",
          ...(this.config.egressGatewayUrl
            ? ["--mount", `type=volume,src=${this.config.egressSocketVolume},dst=/run/egress,readonly`]
            : []),
          "--security-opt",
          "no-new-privileges",
          // Bubblewrap must create the command's user/mount namespaces before its
          // inner no-new-privs + seccomp filter is installed. Docker's default
          // profile blocks that bootstrap even though the container has no SYS_ADMIN.
          "--security-opt",
          "seccomp=unconfined",
          // Docker's masked system paths otherwise prevent bubblewrap from
          // mounting a fresh /proc inside the command PID namespace.
          "--security-opt",
          "systempaths=unconfined",
          "--cap-drop",
          "ALL",
          // Trusted transfers must access guest-owned files. The runner drops
          // to UID 1000 before entering bubblewrap, and the inner command drops
          // every capability before execution.
          ...["SETUID", "SETGID", "CHOWN", "KILL", "DAC_OVERRIDE"].flatMap((cap) => ["--cap-add", cap]),
          "--cpus",
          String(this.config.cpu),
          "--memory",
          `${this.config.memoryMiB}m`,
          "--memory-swap",
          `${this.config.memoryMiB}m`,
          "--pids-limit",
          String(this.config.pids),
          "--tmpfs",
          `/workspace:rw,nosuid,nodev,size=${this.config.diskMiB}m`,
          "--tmpfs",
          "/tmp:rw,nosuid,nodev,size=64m",
          "--tmpfs",
          "/run/control:rw,nosuid,nodev,size=16m,mode=0700",
          "--tmpfs",
          `/run/output:rw,nosuid,nodev,size=${this.config.diskMiB}m,mode=0755`,
          ...Object.entries(labels).flatMap(([k, v]) => ["--label", `${k}=${v}`]),
          ...Object.entries(env).flatMap(([k, v]) => ["--env", `${k}=${v}`]),
          this.config.image,
        ]);
        await this.call(["start", name]);
      } else {
        await this.call(["create", "-f", "-"], JSON.stringify(this.pod(name, labels, env)));
        await this.call(["wait", "--for=condition=Ready", `pod/${name}`, "--timeout=25s"]);
      }
      for (let attempt = 0; ; attempt++) {
        signal?.throwIfAborted();
        try {
          const health = await this.control(name, { op: "health" });
          if ((health as { ready?: boolean }).ready !== true) throw new Error("sandbox not ready");
          break;
        } catch (error) {
          if (attempt >= 20) throw error;
          await new Promise((resolve) => {
            setTimeout(resolve, 100);
          });
        }
      }
      return this.bind(name, scope);
    } catch (error) {
      const current = await this.inspect(name).catch(() => null);
      if (current?.[`${LABEL}.attempt`] === attempt) await this.remove(name).catch(() => {});
      throw error;
    }
  }
  pod(name: string, labels: Record<string, string>, env: Record<string, string>) {
    return {
      apiVersion: "v1",
      kind: "Pod",
      metadata: { name, namespace: this.config.namespace, labels },
      spec: {
        runtimeClassName: this.config.runtime,
        automountServiceAccountToken: false,
        enableServiceLinks: false,
        restartPolicy: "Never",
        activeDeadlineSeconds:
          this.config.ttlSeconds + this.config.warmRetentionSeconds + this.config.finalizationGraceSeconds,
        terminationGracePeriodSeconds: 5,
        securityContext: { seccompProfile: { type: "Unconfined" } },
        containers: [
          {
            name: "runtime",
            image: this.config.image,
            env: Object.entries(env).map(([name, value]) => ({ name, value })),
            securityContext: {
              runAsUser: 0,
              allowPrivilegeEscalation: false,
              readOnlyRootFilesystem: true,
              // Bubblewrap replaces this outer view with a fresh /proc in the
              // command PID namespace before executing untrusted code.
              procMount: "Unmasked",
              capabilities: {
                drop: ["ALL"],
                add: ["SETUID", "SETGID", "CHOWN", "KILL", "DAC_OVERRIDE"],
              },
              // The trusted runner creates bubblewrap namespaces, then installs
              // the command-level seccomp filter inside that namespace.
              seccompProfile: { type: "Unconfined" },
            },
            resources: {
              requests: { cpu: "100m", memory: "128Mi" },
              limits: {
                cpu: String(this.config.cpu),
                memory: `${this.config.memoryMiB}Mi`,
                "ephemeral-storage": `${this.config.diskMiB + 128}Mi`,
              },
            },
            volumeMounts: [
              { name: "work", mountPath: "/workspace" },
              { name: "tmp", mountPath: "/tmp" },
              { name: "control", mountPath: "/run/control" },
              { name: "output", mountPath: "/run/output" },
            ],
          },
        ],
        volumes: [
          { name: "work", emptyDir: { sizeLimit: `${this.config.diskMiB}Mi` } },
          { name: "tmp", emptyDir: { medium: "Memory", sizeLimit: "64Mi" } },
          { name: "control", emptyDir: { medium: "Memory", sizeLimit: "16Mi" } },
          { name: "output", emptyDir: { sizeLimit: `${this.config.diskMiB}Mi` } },
        ],
      },
    };
  }
  async control(name: string, input: object) {
    const raw = await this.call(this.execArgs(name, ["request"], true), JSON.stringify(input));
    const value = JSON.parse(raw) as { error?: string; result?: unknown };
    if (value.error || !value.result) throw new Error(value.error ?? "missing runner response");
    return value.result;
  }
  private async bind(id: string, scope: Scope) {
    const computeExpires = Date.now() + this.config.ttlSeconds * 1000;
    try {
      await this.control(id, { op: "bind_scope", scope, expires_at: computeExpires });
    } catch (error) {
      if (error instanceof Error && /sandbox scope (?:is )?superseded|workspace generation/iu.test(error.message)) {
        throw new SandboxScopeSupersededError("sandbox scope was superseded", { cause: error });
      }
      throw error;
    }
    const health = await this.control(id, { op: "health" });
    if ((health as { ready?: boolean }).ready !== true) throw new Error("sandbox not ready");
    return { id, workdir: "/workspace/work", expires_at: new Date(computeExpires).toISOString() };
  }
  async process(id: string, scope: Scope, input: object) {
    return processSchema.parse(await this.scopedControl(id, scope, input));
  }
  async terminateAllProcesses(id: string, scope: Scope) {
    return this.scopedControl(id, scope, { op: "terminate_all_processes" }, "resource") as Promise<{
      terminated: boolean;
    }>;
  }
  async snapshot(id: string, scope: Scope) {
    return workspaceSnapshotSchema.parse(await this.scopedControl(id, scope, { op: "snapshot" }, "resource"));
  }
  async inventory(id: string, scope: Scope) {
    return workspaceSnapshotSchema.parse(await this.scopedControl(id, scope, { op: "inventory" }));
  }
  async retain(id: string, scope: Scope) {
    return this.scopedControl(id, scope, { op: "retain_scope" }, "resource") as Promise<{ retained: boolean }>;
  }
  async acquireWorkspaceEdit(id: string, scope: Scope, token: string = randomUUID(), createOnly = false) {
    return this.scopedControl(id, scope, { op: "begin_workspace_edit", token, create_only: createOnly }) as Promise<{
      token: string;
    }>;
  }
  async releaseWorkspaceEdit(id: string, scope: Scope, token: string) {
    return this.scopedControl(id, scope, { op: "end_workspace_edit", token }, "resource") as Promise<{
      released: boolean;
    }>;
  }
  private async acquireFileRead(id: string, scope: Scope, workspaceEditToken?: string) {
    return this.scopedControl(
      id,
      scope,
      { op: "begin_file_read", token: randomUUID(), ...(workspaceEditToken && { workspace_edit: workspaceEditToken }) },
      "resource",
    ) as Promise<{ token: string }>;
  }
  private async releaseFileRead(id: string, scope: Scope, token: string) {
    return this.scopedControl(id, scope, { op: "end_file_read", token }, "resource") as Promise<{
      released: boolean;
    }>;
  }
  async remove(name: string) {
    try {
      await this.call(
        this.config.backend === "docker"
          ? ["rm", "--force", name]
          : ["delete", "pod", name, "--ignore-not-found", "--wait=false"],
      );
    } catch (error) {
      if (!(error instanceof Error && /No such (container|object)/i.test(error.message))) throw error;
    }
  }
  async destroy(id: string, scope: Scope) {
    await this.scopedControl(id, scope, { op: "destroy_scope" }, "resource");
    // Delete by the unforgeable scoped name; succeeds even when initialization
    // never completed. The manager namespace is dedicated to these resources.
    if (!scope.environment) await this.remove(id);
  }
  async list(): Promise<Array<{ name: string; labels: Record<string, string> }>> {
    if (this.config.backend === "docker") {
      const names = (await this.call(["ps", "-a", "--filter", `label=${LABEL}=true`, "--format", "{{.Names}}"]))
        .trim()
        .split("\n")
        .filter(Boolean);
      const rows = await Promise.all(
        names.map(async (name) => {
          try {
            return { name, labels: await this.inspect(name) };
          } catch (error) {
            if (error instanceof SandboxNotFoundError) return null;
            throw error;
          }
        }),
      );
      return rows.filter((row) => row !== null);
    }
    const raw = JSON.parse(await this.call(["get", "pods", "-l", `${LABEL}=true`, "-o", "json"])) as {
      items: Array<{ metadata: { name: string; labels: Record<string, string> } }>;
    };
    return raw.items.map(({ metadata }) => metadata);
  }
  async reap() {
    const expired = (await this.list()).filter((r) => {
      const deadline = Number(r.labels[`${LABEL}.expires`]);
      return !Number.isSafeInteger(deadline) || deadline <= Date.now();
    });
    const results = await Promise.allSettled(expired.map((r) => this.remove(r.name)));
    for (const result of results) if (result.status === "rejected") throw result.reason;
  }
  async upload(
    id: string,
    scope: Scope,
    path: string,
    body: ReadableStream<Uint8Array>,
    signal: AbortSignal,
    workspaceEditToken?: string,
    conditions?: { mode?: "create" | "overwrite"; expectedSha256?: string },
  ) {
    await this.assertOwner(id, scope);
    filePath(path);
    if (path === ".home" || path.startsWith(".home/")) {
      throw new Error("file writes cannot target runtime state");
    }
    if (conditions?.mode === "overwrite" && !conditions.expectedSha256) {
      throw new Error("conditional overwrite requires expected SHA-256");
    }
    if (conditions?.expectedSha256 && !/^[a-f0-9]{64}$/u.test(conditions.expectedSha256)) {
      throw new Error("invalid expected file SHA-256");
    }
    const edit = await this.acquireWorkspaceEdit(
      id,
      scope,
      workspaceEditToken,
      !workspaceEditToken && conditions?.mode === "create",
    );
    const startUpload = () =>
      spawn(
        this.executable,
        [
          ...this.prefix,
          ...this.execArgs(
            id,
            [
              "write",
              path,
              String(this.config.maxTransferBytes),
              conditions?.mode ?? "upsert",
              conditions?.expectedSha256 ?? "-",
            ],
            true,
          ),
        ],
        { stdio: ["pipe", "ignore", "pipe"], signal },
      );
    let child: ReturnType<typeof startUpload>;
    try {
      child = startUpload();
    } catch (error) {
      if (!workspaceEditToken) await this.releaseWorkspaceEdit(id, scope, edit.token);
      throw error;
    }
    let stderr = "";
    child.stderr.on("data", (data: Buffer) => {
      stderr = (stderr + data.toString()).slice(-2000);
    });
    const completion = new Promise<void>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(stderr || "file import failed"))));
    });
    let bytes = 0;
    const limit = this.config.maxTransferBytes;
    const transfer = pipeline(
      Readable.fromWeb(body as never),
      async function* (source) {
        for await (const chunk of source) {
          bytes += chunk.length;
          if (bytes > limit) throw new Error("file exceeds transfer limit");
          for (let offset = 0; offset < chunk.length; offset += 65536) {
            const part = chunk.subarray(offset, offset + 65536);
            const length = Buffer.alloc(4);
            length.writeUInt32BE(part.length);
            yield length;
            yield part;
          }
        }
        // An explicit end frame commits the file. EOF after a broken HTTP stream
        // never commits a partial source snapshot.
        yield Buffer.alloc(4);
      },
      child.stdin,
      { signal },
    );
    try {
      await Promise.all([completion, transfer]);
    } catch (error) {
      child.kill("SIGKILL");
      await Promise.allSettled([completion, transfer]);
      throw error;
    } finally {
      if (!workspaceEditToken) await this.releaseWorkspaceEdit(id, scope, edit.token);
    }
  }
  async deleteFile(id: string, scope: Scope, path: string, expectedSha256: string, signal: AbortSignal) {
    await this.assertOwner(id, scope);
    filePath(path);
    if (path === ".home" || path.startsWith(".home/") || path === "sources" || path.startsWith("sources/")) {
      throw new Error("file deletes cannot target runtime state or imported sources");
    }
    if (!/^[a-f0-9]{64}$/u.test(expectedSha256)) throw new Error("invalid expected file SHA-256");
    const edit = await this.acquireWorkspaceEdit(id, scope);
    try {
      await this.call(this.execArgs(id, ["delete", path, expectedSha256]), undefined, signal);
    } finally {
      await this.releaseWorkspaceEdit(id, scope, edit.token);
    }
  }
  async download(id: string, scope: Scope, path: string, signal: AbortSignal, workspaceEditToken?: string) {
    filePath(path);
    const lease = await this.acquireFileRead(id, scope, workspaceEditToken);
    let info: { size: number };
    let child: FileReadProcess;
    try {
      info = JSON.parse(await this.call(this.execArgs(id, ["stat", path, String(this.config.maxTransferBytes)]))) as {
        size: number;
      };
      child = this.spawnProcess(
        this.executable,
        [...this.prefix, ...this.execArgs(id, ["read", path, String(this.config.maxTransferBytes)])],
        { stdio: ["ignore", "pipe", "pipe"], signal },
      ) as FileReadProcess;
    } catch (error) {
      await this.releaseFileRead(id, scope, lease.token);
      throw error;
    }
    let stderr = "";
    child.stderr.on("data", (data: Buffer) => {
      stderr = (stderr + data.toString()).slice(-2000);
    });
    const completion = new Promise<void>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(stderr || "file export failed"))));
    });
    // Observe rejection immediately, but do not report EOF until the helper has
    // confirmed the entire transfer. Truncated artifacts must never be published.
    void completion.catch(() => {});
    let cleanupPromise: Promise<void> | undefined;
    const cleanup = () => {
      cleanupPromise ??= (async () => {
        child.kill("SIGKILL");
        await completion.catch(() => {});
        await this.releaseFileRead(id, scope, lease.token);
      })();
      return cleanupPromise;
    };
    const stream = Readable.from(
      (async function* () {
        try {
          yield* child.stdout;
          await completion;
        } finally {
          await cleanup();
        }
      })(),
    );
    // Cancellation can close a never-started async generator without entering
    // its finally block. The stream close hook still terminates the helper and
    // releases the guest-owned scope lease.
    stream.once("close", () => void cleanup().catch(() => {}));
    return { body: Readable.toWeb(stream) as ReadableStream<Uint8Array>, size: info.size };
  }
}
