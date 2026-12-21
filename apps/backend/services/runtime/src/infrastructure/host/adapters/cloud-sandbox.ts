import { createHash, randomBytes } from "node:crypto";

import type { ScreenshotPublication } from "@repo/agent-plugins/browser";
import {
  type CommandOutputMetadata,
  type SandboxAttempt,
  type SandboxAttemptResult,
  type ProcessIO,
  ProcessManager,
  ProcessTerminationError,
  SandboxManager,
  prepareLinuxFileSystem,
  type SandboxOperation,
  type NetworkSandboxPolicy,
  workspaceMediaType,
  compilePermissionProfile,
  reviewPermissionProfile,
  type PermissionProfile,
  permissionProfileFileAccess,
} from "@repo/runtime-core";
import type { Experimental_SandboxProcess, Experimental_SandboxSession } from "ai";

import type { SandboxProcess } from "#runtime/transport";

import type { ArtifactToolContext } from "../../../application/agent/tools/context.js";
import type { SessionFile } from "../../../application/session-file.js";
import { ATTACHMENT_ROOT, isValidWorkspacePath, workspaceFilename } from "../../../application/workspace-paths.js";
import { sandboxClient } from "../../clients/sandbox.js";
import type { RuntimeSandboxAdapter, SandboxScope } from "../../clients/sandbox.js";
import { storageClient, type StorageClient } from "../../clients/storage.js";
import { logger } from "../../observability/logger.js";
import {
  deleteWorkspaceSessionFile,
  listSessionFiles,
  listPublishedChildFiles,
  publishSessionFile,
  saveSessionFile,
} from "../../persistence/session-files.js";
import { readWorkspaceCheckout, recordWorkspaceCheckout } from "../../persistence/workspace-checkout.js";
import { sandboxExecutionLifecycle, type SandboxExecutionLifecycle } from "../runs/sandbox-executions.js";
import { persistCloudWorkspace } from "../workspace/cloud-workspace.js";
import { SandboxLease } from "./sandbox-lease.js";

type SpawnOptions = Parameters<Experimental_SandboxSession["spawn"]>[0];
type WritableProcess = Experimental_SandboxProcess & { stdin: WritableStream<Uint8Array> };

export interface SandboxDependencies {
  sandbox: () => Pick<
    RuntimeSandboxAdapter,
    | "create"
    | "destroy"
    | "start"
    | "write"
    | "cancel"
    | "upload"
    | "download"
    | "deleteFile"
    | "snapshot"
    | "inventory"
    | "retain"
  >;
  asset: () => Pick<StorageClient, "content" | "upload" | "appendRevision" | "prepareClaim" | "activateClaim">;
  files: typeof listSessionFiles;
  childFiles: typeof listPublishedChildFiles;
  checkout: typeof readWorkspaceCheckout;
  recordCheckout: typeof recordWorkspaceCheckout;
  publish: typeof publishSessionFile;
  update: typeof saveSessionFile;
  delete: typeof deleteWorkspaceSessionFile;
  execution: SandboxExecutionLifecycle;
}

const defaults: SandboxDependencies = {
  sandbox: sandboxClient,
  asset: storageClient,
  files: listSessionFiles,
  childFiles: listPublishedChildFiles,
  checkout: readWorkspaceCheckout,
  recordCheckout: recordWorkspaceCheckout,
  publish: publishSessionFile,
  update: saveSessionFile,
  delete: deleteWorkspaceSessionFile,
  execution: sandboxExecutionLifecycle,
};

async function terminateProcess(
  client: Pick<RuntimeSandboxAdapter, "cancel">,
  sandboxId: string,
  processId: string,
  scope: SandboxScope,
) {
  try {
    const receipt = await client.cancel(sandboxId, processId, scope);
    if (!receipt.termination) throw new Error("Guest returned a running process");
  } catch (cause) {
    throw new ProcessTerminationError("Could not confirm remote process termination", { cause });
  }
}

function appendProcessOutput(
  target: { stdout: string; stderr: string; outputMetadata: CommandOutputMetadata },
  process: SandboxProcess,
) {
  target.stdout += process.stdout;
  target.stderr += process.stderr;
  target.outputMetadata.stdout.totalBytes = process.stdout_offset;
  target.outputMetadata.stderr.totalBytes = process.stderr_offset;
  target.outputMetadata.stdout.truncated ||= process.stdout_truncated ?? process.truncated;
  target.outputMetadata.stderr.truncated ||= process.stderr_truncated ?? process.truncated;
}

const sandboxManager = new SandboxManager("linux-seccomp", "/tmp");

function wrapLinuxCommand(
  attempt: SandboxAttempt,
  operation: SandboxOperation,
  options: {
    command: string;
    workingDirectory?: string;
    shell?: string;
    login?: boolean;
    env?: Record<string, string>;
  },
  command?: string[],
) {
  const shell = options.shell ?? "/bin/bash";
  const argv =
    options.shell || options.login
      ? [shell, options.login ? "-lc" : "-c", options.command]
      : [shell, "--noprofile", "--norc", "-c", options.command];
  const wrapped = sandboxManager.transform(attempt.permissionProfile, {
    operation,
    command: command ?? argv,
    env: options.env ?? {},
    cwd: options.workingDirectory ?? "/workspace/work",
  });
  const launch = wrapped.sandbox;
  const network = (policy: NetworkSandboxPolicy) => {
    if (policy.type === "public") return { type: "public" as const, environment_id: attempt.environmentId };
    return {
      type: "managed" as const,
      environment_id: attempt.environmentId,
      endpoints: policy.endpoints.map((endpoint) => {
        if (endpoint.environmentId !== attempt.environmentId)
          throw new Error("network endpoint belongs to a different execution environment");
        return { host: endpoint.host, port: endpoint.port, protocol: endpoint.protocol };
      }),
    };
  };
  return {
    command: wrapped.command,
    workdir: wrapped.cwd,
    env: wrapped.env,
    sandbox: {
      attempt: attempt.attempt,
      ...(attempt.reviewNetwork && launch.type !== "none" && launch.network ? { review_network: true as const } : {}),
      launch:
        launch.type === "none"
          ? launch
          : {
              type: launch.type,
              file_system: prepareLinuxFileSystem(launch.fileSystem),
              network: launch.network && network(launch.network),
            },
      process: { process_id: attempt.process.processId, entry_id: attempt.process.entryId },
    },
  };
}

function sandboxRelativePath(path: string) {
  const relative = path.startsWith("/workspace/")
    ? path.slice("/workspace/".length)
    : `work/${path.replace(/^\.\//, "")}`;
  const segments = relative.split("/");
  if (!relative || segments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw new Error("Sandbox file paths must stay within /workspace.");
  }
  return relative;
}

function publishedFileResult(file: SessionFile, updated: boolean) {
  return {
    file_id: file.id,
    workspace_path: file.workspace_path,
    filename: file.filename,
    title: file.title,
    media_type: file.mime_type,
    etag: file.etag,
    updated,
  };
}

function writableSandboxPath(path: string) {
  const relative = sandboxRelativePath(path);
  if (
    relative === ".home" ||
    relative.startsWith(".home/") ||
    relative === "sources" ||
    relative.startsWith("sources/")
  ) {
    throw new Error("Sandbox writes cannot target runtime state or imported sources.");
  }
  return relative;
}

function shellQuote(value: string) {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

/**
 * Run-scoped implementation of AI SDK 7's Experimental_SandboxSession.
 *
 * The installed SDK contract exposes command, file and process primitives.
 * Runtime restores and finalizes the session workspace around the SDK-owned
 * command/file primitives; deliverable publication remains a product action.
 */
export class RunSandbox implements Experimental_SandboxSession {
  readonly description =
    "A run-scoped Linux sandbox rooted at the session's stable /workspace tree. Business files are restored at their authoritative paths and automatically persisted before teardown; /workspace/sources contains read-only external attachments.";

  private readonly lease: SandboxLease;
  // The kernel revokes command handles before it disposes extensions. Keep
  // the browser control stream until extension EOF or sandbox cancellation.
  private readonly browserControls = new ProcessManager();
  private refreshing?: Promise<Array<{ path: string; document_id?: string; file_id?: string }>>;
  private readonly sources = new Map<
    string,
    { fingerprint: string; source: { path: string; document_id?: string; file_id?: string } }
  >();
  private readonly observedFileEtags = new Map<string, string>();
  private fileObservationInitialized = false;
  private sourceManifest = "";
  constructor(
    private readonly context: ArtifactToolContext & { attemptEpoch: string },
    private readonly deps: SandboxDependencies = defaults,
    ownerSignal?: AbortSignal,
    private helperPermissionProfile: PermissionProfile = compilePermissionProfile(":workspace", {
      workspaceRoots: ["/workspace", "/workspace/work"],
    }).profile,
    private readonly helperProcesses: ProcessManager = new ProcessManager(),
  ) {
    const scope = {
      session_id: context.sessionId,
      run_id: context.runId,
      attempt_epoch: context.attemptEpoch,
    };
    this.lease = new SandboxLease({
      scope,
      client: deps.sandbox,
      journal: deps.execution,
      restore: (id, boundScope) => this.hydrate(id, boundScope, true),
      persist: (id, boundScope) =>
        persistCloudWorkspace({ ...this.context, workspaceGeneration: boundScope.workspace_generation }, id, this.deps),
      stopProcesses: () => {
        try {
          this.helperProcesses.closeAll();
        } finally {
          this.browserControls.closeAll();
        }
      },
      owner: ownerSignal,
    });
  }

  get attached() {
    return this.lease.attached;
  }

  setHelperPermissionProfile(profile: PermissionProfile) {
    this.helperPermissionProfile = profile;
  }

  private operationSignal(signal?: AbortSignal) {
    return signal ? AbortSignal.any([this.lease.signal, signal]) : this.lease.signal;
  }

  private get scope(): SandboxScope {
    return this.lease.scope;
  }

  ensure(signal?: AbortSignal) {
    return this.lease.open(signal);
  }

  private async visibleFiles(scope: SandboxScope) {
    const own = this.deps.files({ sessionId: this.context.sessionId });
    if (!scope.environment) return own;
    const [inherited, local] = await Promise.all([this.deps.files({ sessionId: scope.environment.session_id }), own]);
    return [...inherited, ...local];
  }

  private async hydrate(id: string, scope: SandboxScope = this.scope, opening = false) {
    const signal = this.lease.signal;
    const client = this.deps.sandbox();
    const imported: Array<{ path: string; document_id?: string; file_id?: string }> = [];
    const [files, inventory] = await Promise.all([
      this.visibleFiles(scope),
      scope.environment ? { files: [] } : client.inventory(id, scope),
    ]);
    const remaining = new Map(inventory.files.map((entry) => [entry.path, entry]));
    for (const file of files) {
      signal.throwIfAborted();
      const path = sandboxRelativePath(file.workspace_path);
      const source = { path: file.workspace_path, file_id: file.id };
      const key = `file:${file.id}`;
      const fingerprint = `${file.asset_id}:${file.revision_id}:${path}`;
      const existing = remaining.get(path);
      remaining.delete(path);
      if (this.sources.get(key)?.fingerprint === fingerprint) continue;
      if (
        scope.environment &&
        (file.session_id !== this.context.sessionId || !file.workspace_path.startsWith(ATTACHMENT_ROOT))
      ) {
        // The root owns the live tree, including uncommitted edits to published files.
        this.sources.set(key, { fingerprint, source });
        imported.push(source);
        continue;
      }
      if (existing?.sha256 !== file.sha256 || existing.size !== file.size) {
        const body = await this.deps.asset().content({
          assetId: file.asset_id,
          revisionId: file.revision_id,
          signal,
        });
        try {
          await client.upload(id, scope, path, body, signal);
        } finally {
          if (!body.locked) await body.cancel().catch(() => {});
        }
      }
      this.sources.set(key, { fingerprint, source });
      if (!file.workspace_path.startsWith(ATTACHMENT_ROOT)) {
        await this.deps.recordCheckout(this.context.sessionId, this.context, file);
      }
      imported.push(source);
    }
    for (const stale of opening ? remaining.values() : []) {
      signal.throwIfAborted();
      await client.deleteFile(id, scope, stale.path, stale.sha256, signal);
    }
    const manifest = `${JSON.stringify(
      {
        version: 1,
        files: files.map((file) => ({
          file_id: file.id,
          path: file.workspace_path,
          etag: file.etag,
          revision_id: file.revision_id,
          editable: file.editable,
        })),
      },
      null,
      2,
    )}\n`;
    if (!scope.environment && files.length > 0 && manifest !== this.sourceManifest) {
      await client.upload(id, scope, "sources/workspace-manifest.json", new Blob([manifest]).stream(), signal);
      this.sourceManifest = manifest;
    }
    return imported;
  }

  async stageAttachment(file: SessionFile, signal: AbortSignal) {
    if (!this.lease.started) return; // First use hydrates the current session inventory.
    if (!file.workspace_path.startsWith(ATTACHMENT_ROOT)) throw new Error("expected a session attachment");
    const session = await this.ensure(signal);
    const path = sandboxRelativePath(file.workspace_path);
    const key = `file:${file.id}`;
    const fingerprint = `${file.asset_id}:${file.revision_id}:${path}`;
    if (this.sources.get(key)?.fingerprint === fingerprint) return;
    const active = this.operationSignal(signal);
    const body = await this.deps
      .asset()
      .content({ assetId: file.asset_id, revisionId: file.revision_id, signal: active });
    try {
      await this.deps.sandbox().upload(session.id, this.scope, path, body, active);
      this.sources.set(key, { fingerprint, source: { path: file.workspace_path, file_id: file.id } });
    } finally {
      if (!body.locked) await body.cancel().catch(() => {});
    }
  }

  async refresh(signal?: AbortSignal) {
    const existed = this.lease.started;
    const session = await this.ensure(signal);
    const sources = existed
      ? await (this.refreshing ??= this.hydrate(session.id).finally(() => {
          this.refreshing = undefined;
        }))
      : [...this.sources.values()].map((entry) => entry.source);
    return { sources };
  }

  async observeWorkspaceBaseline(): Promise<void> {
    const files = await this.deps.files({
      sessionId: this.context.sessionId,
    });
    this.observedFileEtags.clear();
    for (const file of files) this.observedFileEtags.set(file.id, file.etag);
    this.fileObservationInitialized = true;
  }

  async consumeExternalFileChanges(): Promise<Array<{ path: string; writer: string | null }>> {
    const files = await this.deps.files({
      sessionId: this.context.sessionId,
    });
    if (!this.fileObservationInitialized) {
      await this.observeWorkspaceBaseline();
      return [];
    }
    const changes = files
      .filter(
        (file) =>
          this.observedFileEtags.get(file.id) !== file.etag &&
          file.last_writer.type === "user" &&
          file.last_writer.id !== this.context.runId,
      )
      .map((file) => ({ path: file.workspace_path, writer: file.last_writer.id }));
    this.observedFileEtags.clear();
    for (const file of files) this.observedFileEtags.set(file.id, file.etag);
    return changes;
  }

  async runAttempt(
    attempt: SandboxAttempt,
    options: {
      command: string;
      shell?: string;
      login?: boolean;
      io?: ProcessIO;
      workingDirectory?: string;
      env?: Record<string, string>;
      timeoutMs?: number;
      abortSignal?: AbortSignal;
    },
    operation: SandboxOperation = "command",
  ): Promise<SandboxAttemptResult> {
    const attemptSignal = options.abortSignal
      ? AbortSignal.any([attempt.abortSignal, options.abortSignal])
      : attempt.abortSignal;
    const signal = this.operationSignal(attemptSignal);
    const client = this.deps.sandbox();
    const session = await this.ensure(attemptSignal);
    let process = await client.start(
      session.id,
      {
        ...wrapLinuxCommand(attempt, operation, options),
        tty: options.io?.tty ?? false,
        retain_output: Boolean(options.io),
        yield_time_ms: options.io ? (attempt.reviewNetwork ? 250 : 0) : 10_000,
        ...(options.timeoutMs !== undefined
          ? { timeout_ms: options.timeoutMs }
          : options.io
            ? {}
            : { timeout_ms: 120_000 }),
        scope: this.scope,
        request_id: randomBytes(16).toString("hex"),
      },
      signal,
    );
    const output = {
      stdout: "",
      stderr: "",
      outputMetadata: {
        stdout: { totalBytes: 0, truncated: false },
        stderr: { totalBytes: 0, truncated: false },
      },
    };
    let cursor = 0;
    const capture = (chunk: SandboxProcess) => {
      if (options.io) {
        if (chunk.retained_output_path) options.io.retainOutput({ path: chunk.retained_output_path });
        // The two absolute byte offsets advance only on reads, never on stdin acknowledgements.
        const end = chunk.stdout_offset + chunk.stderr_offset;
        options.io.output(chunk.stdout + chunk.stderr, { totalBytes: end - cursor, truncated: chunk.truncated });
        cursor = end;
      } else appendProcessOutput(output, chunk);
    };
    capture(process);
    const processId = process.session_id;
    options.io?.started(
      options.io.tty
        ? async (chars, requestId) => {
            signal.throwIfAborted();
            await client.write(
              session.id,
              processId,
              {
                scope: this.scope,
                request_id: requestId,
                chars,
                yield_time_ms: 0,
                stdout_offset: process.stdout_offset,
                stderr_offset: process.stderr_offset,
              },
              signal,
            );
          }
        : undefined,
    );
    let pending: { id: string; stop: AbortController; done: Promise<void>; allow?: boolean } | undefined;
    try {
      while (process.termination === null) {
        signal.throwIfAborted();
        const target = process.network_review;
        if (pending && pending.id !== target?.id) {
          pending.stop.abort();
          await pending.done;
          pending = undefined;
        }
        if (target && !pending) {
          const stop = new AbortController();
          const review = { id: target.id, stop, done: Promise.resolve(), allow: undefined as boolean | undefined };
          pending = review;
          const endpoint = {
            environmentId: target.environment_id,
            host: target.host,
            port: target.port,
            protocol: target.protocol,
          };
          review.done = Promise.resolve(
            target.environment_id === attempt.environmentId && attempt.reviewNetwork
              ? attempt.reviewNetwork(endpoint, AbortSignal.any([signal, stop.signal]))
              : false,
          ).then(
            (allow) => {
              review.allow = allow;
            },
            () => {
              review.allow = false;
            },
          );
        }
        process = await client.write(
          session.id,
          process.session_id,
          {
            scope: this.scope,
            request_id: randomBytes(16).toString("hex"),
            chars: "",
            ...(pending?.allow !== undefined
              ? { network_decision: { id: pending.id, allow: pending.allow } }
              : pending
                ? { observed_network_review: pending.id }
                : {}),
            yield_time_ms: options.io || pending ? 250 : 10_000,
            stdout_offset: process.stdout_offset,
            stderr_offset: process.stderr_offset,
          },
          signal,
        );
        capture(process);
      }
    } finally {
      pending?.stop.abort();
      try {
        if (process.termination === null) await terminateProcess(client, session.id, processId, this.scope);
      } finally {
        await pending?.done;
      }
    }
    const termination = process.termination;
    switch (termination.type) {
      case "exit":
        return { type: "exit", exitCode: termination.exit_code, ...output };
      case "timeout":
        return { type: "timeout", timeoutMs: termination.timeout_ms, ...output };
      case "start-error":
        return { type: "start-error", message: termination.message, ...output };
      case "sandbox-unavailable":
        return { type: "sandbox-unavailable", message: termination.message, ...output };
      case "sandbox-violation": {
        const violation = termination.violation;
        return {
          type: "sandbox-violation",
          violation:
            violation.type === "network"
              ? {
                  type: "network",
                  environmentId: violation.environment_id,
                  host: violation.host,
                  port: violation.port,
                  protocol: violation.protocol,
                }
              : violation,
          ...output,
        };
      }
    }
    throw new Error("Sandbox returned an unknown process termination.");
  }

  private async runHelper(
    options: {
      command: string;
      workingDirectory?: string;
      env?: Record<string, string>;
      timeoutMs?: number;
      abortSignal?: AbortSignal;
    },
    operation: SandboxOperation = "file-system-helper",
    permissionProfile = this.helperPermissionProfile,
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    return this.helperProcesses.run(async (identity, abortSignal) => {
      const result = await this.runAttempt(
        {
          attempt: 1,
          environmentId: "cloud",
          permissionProfile,
          process: identity,
          abortSignal,
        },
        options,
        operation,
      );
      switch (result.type) {
        case "exit":
          return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
        case "timeout":
          return { exitCode: 124, stdout: result.stdout, stderr: result.stderr };
        case "sandbox-violation":
          throw new Error(result.stderr || "Sandbox helper was denied by its permission profile.");
        case "sandbox-unavailable":
        case "start-error":
          throw new Error(result.message);
      }
      throw new Error("Sandbox helper returned an unknown process result.");
    });
  }

  runReviewCommand(command: string, parent: PermissionProfile, signal: AbortSignal) {
    signal.throwIfAborted();
    const permissionProfile = reviewPermissionProfile(parent);
    return this.helperProcesses.run((process, abortSignal) =>
      this.runAttempt(
        { attempt: 1, environmentId: "cloud", permissionProfile, process, abortSignal },
        { command, abortSignal: signal },
      ),
    );
  }

  run(options: {
    command: string;
    workingDirectory?: string;
    env?: Record<string, string>;
    timeoutMs?: number;
    abortSignal?: AbortSignal;
  }): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    return this.runHelper(options, "command");
  }

  private checkFileAccess(relative: string, access: "read" | "write", profile = this.helperPermissionProfile) {
    const path = `/workspace/${relative}`;
    if (permissionProfileFileAccess(profile, { path, access }) !== "allowed") {
      throw new Error(`The active permission profile does not grant ${access} access to ${path}.`);
    }
  }

  async readFile(options: { path: string; permissionProfile?: PermissionProfile; abortSignal?: AbortSignal }) {
    const relative = sandboxRelativePath(options.path);
    this.checkFileAccess(relative, "read", options.permissionProfile);
    const absolute = `/workspace/${relative}`;
    const check = await this.runHelper(
      {
        command: `test -f ${shellQuote(absolute)}`,
        workingDirectory: "/workspace/work",
        abortSignal: options.abortSignal,
      },
      "file-system-helper",
      options.permissionProfile,
    );
    if (check.exitCode === 1) return null;
    if (check.exitCode !== 0) throw new Error(check.stderr || `Could not inspect sandbox file ${absolute}.`);
    const session = await this.ensure(options.abortSignal);
    return this.deps.sandbox().download(session.id, this.scope, relative, this.operationSignal(options.abortSignal));
  }

  async readBinaryFile(options: { path: string; permissionProfile?: PermissionProfile; abortSignal?: AbortSignal }) {
    const body = await this.readFile(options);
    return body ? new Uint8Array(await new Response(body).arrayBuffer()) : null;
  }

  async readTextFile(options: {
    path: string;
    abortSignal?: AbortSignal;
    encoding?: string;
    startLine?: number;
    endLine?: number;
  }) {
    const bytes = await this.readBinaryFile(options);
    if (!bytes) return null;
    const text = new TextDecoder(options.encoding ?? "utf-8").decode(bytes);
    if (options.startLine === undefined && options.endLine === undefined) return text;
    const start = options.startLine ?? 1;
    const end = options.endLine ?? Number.POSITIVE_INFINITY;
    if (
      !Number.isInteger(start) ||
      start < 1 ||
      (!Number.isInteger(end) && end !== Number.POSITIVE_INFINITY) ||
      end < start
    ) {
      throw new RangeError("Sandbox text line ranges are 1-based and inclusive.");
    }
    return text
      .split("\n")
      .slice(start - 1, end)
      .join("\n");
  }

  async readTextSnapshot(options: { path: string; permissionProfile?: PermissionProfile; abortSignal?: AbortSignal }) {
    const bytes = await this.readBinaryFile(options);
    if (!bytes) return null;
    if (bytes.byteLength > 2 * 1024 * 1024) {
      throw new Error("Text file exceeds the 2 MiB direct-edit limit; use a bounded Bash command instead.");
    }
    let content: string;
    try {
      content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      const error = new Error("File is not valid UTF-8 text; use Bash or a binary-aware tool instead.");
      Object.assign(error, { code: "FILE_NOT_TEXT" });
      throw error;
    }
    if (content.includes("\0")) {
      const error = new Error("File contains null bytes and is not supported by direct text tools.");
      Object.assign(error, { code: "FILE_NOT_TEXT" });
      throw error;
    }
    return {
      content,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      bytes: bytes.byteLength,
    };
  }

  async writeFile(options: { path: string; content: ReadableStream<Uint8Array>; abortSignal?: AbortSignal }) {
    const relative = writableSandboxPath(options.path);
    this.checkFileAccess(relative, "write");
    const session = await this.ensure(options.abortSignal);
    await this.deps
      .sandbox()
      .upload(session.id, this.scope, relative, options.content, this.operationSignal(options.abortSignal));
  }

  async writeBinaryFile(options: { path: string; content: Uint8Array; abortSignal?: AbortSignal }) {
    await this.writeFile({ ...options, content: new Blob([options.content]).stream() });
  }

  async writeTextFile(options: { path: string; content: string; abortSignal?: AbortSignal; encoding?: string }) {
    const encoding = (options.encoding ?? "utf-8").toLowerCase();
    if (encoding !== "utf-8" && encoding !== "utf8") {
      throw new Error(`Sandbox text writes do not support ${options.encoding} encoding.`);
    }
    await this.writeBinaryFile({ ...options, content: new TextEncoder().encode(options.content) });
  }

  async writeTextFileConditional(options: {
    path: string;
    permissionProfile?: PermissionProfile;
    content: string;
    mode: "create" | "overwrite";
    expectedSha256?: string;
    abortSignal?: AbortSignal;
  }) {
    const bytes = new TextEncoder().encode(options.content);
    if (bytes.byteLength > 2 * 1024 * 1024) throw new Error("File content exceeds the 2 MiB direct-edit limit.");
    const relative = writableSandboxPath(options.path);
    this.checkFileAccess(relative, "write", options.permissionProfile);
    const session = await this.ensure(options.abortSignal);
    await this.deps
      .sandbox()
      .upload(
        session.id,
        this.scope,
        relative,
        new Blob([bytes]).stream(),
        this.operationSignal(options.abortSignal),
        undefined,
        { mode: options.mode, ...(options.expectedSha256 ? { expectedSha256: options.expectedSha256 } : {}) },
      );
    return {
      path: `/workspace/${relative}`,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      bytes: bytes.byteLength,
      created: options.mode === "create",
    };
  }

  async deleteTextFile(options: {
    path: string;
    expectedSha256: string;
    permissionProfile?: PermissionProfile;
    abortSignal?: AbortSignal;
  }) {
    const relative = writableSandboxPath(options.path);
    this.checkFileAccess(relative, "write", options.permissionProfile);
    const session = await this.ensure(options.abortSignal);
    await this.deps
      .sandbox()
      .deleteFile(session.id, this.scope, relative, options.expectedSha256, this.operationSignal(options.abortSignal));
  }

  async stat(options: {
    path: string;
    abortSignal?: AbortSignal;
  }): Promise<{ type: "file" | "directory" | "other"; size: number } | null> {
    const absolute = `/workspace/${sandboxRelativePath(options.path)}`;
    const result = await this.runHelper({
      command: `if [ ! -e ${shellQuote(absolute)} ]; then exit 44; fi
if [ -f ${shellQuote(absolute)} ]; then kind=file
elif [ -d ${shellQuote(absolute)} ]; then kind=directory
else kind=other
fi
printf '%s\\n' "$kind"
stat -Lc '%s' -- ${shellQuote(absolute)}`,
      workingDirectory: "/workspace/work",
      abortSignal: options.abortSignal,
    });
    if (result.exitCode === 44) return null;
    if (result.exitCode !== 0) throw new Error(result.stderr || `Could not inspect sandbox path ${absolute}.`);
    const [type, sizeText] = result.stdout.trimEnd().split("\n");
    const size = Number(sizeText);
    if ((type !== "file" && type !== "directory" && type !== "other") || !Number.isSafeInteger(size) || size < 0) {
      throw new Error(`Sandbox returned invalid stat data for ${absolute}.`);
    }
    return { type, size };
  }

  async listDirectory(options: { path: string; abortSignal?: AbortSignal }) {
    const absolute = `/workspace/${sandboxRelativePath(options.path)}`;
    const result = await this.runHelper({
      command: `if [ ! -e ${shellQuote(absolute)} ]; then exit 44; fi
if [ ! -d ${shellQuote(absolute)} ]; then exit 45; fi
find -H ${shellQuote(absolute)} -mindepth 1 -maxdepth 1 -printf '%f\\0%y\\0'`,
      workingDirectory: "/workspace/work",
      abortSignal: options.abortSignal,
    });
    if (result.exitCode === 44) return null;
    if (result.exitCode === 45) throw new Error(`Sandbox path is not a directory: ${absolute}.`);
    if (result.exitCode !== 0) throw new Error(result.stderr || `Could not list sandbox directory ${absolute}.`);
    const fields = result.stdout.split("\0");
    if (fields.at(-1) === "") fields.pop();
    if (fields.length % 2 !== 0) throw new Error(`Sandbox returned an invalid directory listing for ${absolute}.`);
    const entries: Array<{ name: string; type: "file" | "directory" | "symlink" | "other" }> = [];
    for (let index = 0; index < fields.length; index += 2) {
      const name = fields[index];
      const kind = fields[index + 1];
      entries.push({
        name,
        type: kind === "f" ? "file" : kind === "d" ? "directory" : kind === "l" ? "symlink" : "other",
      });
    }
    return entries;
  }

  async deleteFile(options: { path: string; abortSignal?: AbortSignal }) {
    const absolute = `/workspace/${writableSandboxPath(options.path)}`;
    const result = await this.runHelper({
      command: `if [ -d ${shellQuote(absolute)} ] && [ ! -L ${shellQuote(absolute)} ]; then exit 45; fi
if [ ! -e ${shellQuote(absolute)} ] && [ ! -L ${shellQuote(absolute)} ]; then exit 44; fi
rm -- ${shellQuote(absolute)}`,
      workingDirectory: "/workspace/work",
      abortSignal: options.abortSignal,
    });
    if (result.exitCode === 44) return false;
    if (result.exitCode === 45) throw new Error(`Sandbox path is a directory: ${absolute}.`);
    if (result.exitCode !== 0) throw new Error(result.stderr || `Could not delete sandbox file ${absolute}.`);
    return true;
  }

  async stagePublishedFile(file: SessionFile, content: Uint8Array, signal?: AbortSignal): Promise<void> {
    if (!this.lease.attached) return;
    const relative = writableSandboxPath(file.workspace_path);
    const session = await this.ensure(signal);
    const client = this.deps.sandbox();
    const active = this.operationSignal(signal);
    try {
      await client.upload(session.id, this.scope, relative, new Blob([content]).stream(), active, undefined, {
        mode: "create",
      });
    } catch (error) {
      active.throwIfAborted();
      // A repeated create or lost upload acknowledgement may leave exactly these bytes in place.
      const actual = await this.fileDigest(session.id, relative, active).catch(() => null);
      if (actual !== file.sha256) throw error;
    }
    await this.deps.recordCheckout(this.context.sessionId, this.context, file);
  }

  private async fileDigest(id: string, path: string, signal: AbortSignal) {
    const body = await this.deps.sandbox().download(id, this.scope, path, signal);
    const hash = createHash("sha256");
    for await (const chunk of body) hash.update(chunk);
    return hash.digest("hex");
  }

  async resolveMediaReferences(
    paths: readonly string[],
    acceptedMediaPrefixes: readonly string[],
    signal?: AbortSignal,
  ) {
    const session = await this.ensure(signal);
    const files = await this.visibleFiles(this.scope);
    const byPath = new Map(
      files.filter((file) => file.workspace_state === "live").map((file) => [file.workspace_path, file]),
    );
    return Promise.all(
      [...new Set(paths)].map(async (candidate) => {
        const relative = sandboxRelativePath(candidate);
        const workspacePath = `/workspace/${relative}`;
        const file = byPath.get(workspacePath);
        if (!file) throw new Error(`Media reference is not a published workspace file: ${workspacePath}`);
        if (!acceptedMediaPrefixes.some((prefix) => file.mime_type.startsWith(prefix))) {
          throw new Error(`Media reference ${workspacePath} has unsupported type ${file.mime_type}`);
        }
        const digest = await this.fileDigest(session.id, relative, this.operationSignal(signal));
        if (digest !== file.sha256) {
          throw new Error(`Media reference changed after publication: ${workspacePath}`);
        }
        return { assetId: file.asset_id, revisionId: file.revision_id, mediaType: file.mime_type };
      }),
    );
  }

  spawn(options: SpawnOptions & { stdin: true }): Promise<WritableProcess>;
  spawn(options: SpawnOptions): Promise<Experimental_SandboxProcess>;
  async spawn(options: SpawnOptions): Promise<Experimental_SandboxProcess | WritableProcess> {
    return this.spawnHelper(options);
  }

  async publishScreenshot({ filename, bytes, toolCallId }: ScreenshotPublication, signal: AbortSignal) {
    if (workspaceFilename(filename) !== filename) throw new Error("Invalid screenshot filename");
    const path = "/workspace/work/screenshots/" + filename;
    const relative = writableSandboxPath(path);
    this.checkFileAccess(relative, "write");
    const session = await this.ensure(signal);
    const active = this.operationSignal(signal);
    await this.deps
      .sandbox()
      .upload(session.id, this.scope, relative, new Blob([bytes]).stream(), active, undefined, { mode: "create" });
    active.throwIfAborted();
    return this.save(path, { toolCallId, artifactIndex: 0 }, active);
  }

  async browserUploads(files: string[], signal: AbortSignal) {
    const session = await this.ensure(signal);
    return Promise.all(
      files.map(async (file) => {
        const relative = sandboxRelativePath(file);
        const path = "/workspace/" + relative;
        if (!isValidWorkspacePath(path) || !path.startsWith("/workspace/work/"))
          throw new Error("Select a workspace file");
        this.checkFileAccess(relative, "read");
        // The same runner file endpoint enforces regular files and rejects symlink traversal.
        const body = await this.deps.sandbox().download(session.id, this.scope, relative, this.operationSignal(signal));
        await body.cancel();
        return path;
      }),
    );
  }

  async startBrowser(signal: AbortSignal, { isolated = false } = {}) {
    await this.ensure(signal);
    const sessionBrowser = !isolated && !this.scope.environment;
    // This command has no shell and no model-controlled argv, environment or permission override.
    const process = await this.spawnHelper(
      { command: "/opt/sandbox/browser", stdin: true },
      {
        sessionBrowser,
        profile: {
          type: "managed",
          fileSystem: {
            type: "restricted",
            entries: [
              { path: "/", access: "read" },
              { path: "/workspace/.home", access: "deny" },
            ],
          },
          network: { type: "public" },
        },
      },
    );
    if (!("stdin" in process)) throw new Error("Missing browser input stream");
    await process.stderr.cancel();
    return {
      ...process,
      sessionBrowser,
      kill: async () => {
        await process.kill();
      },
    };
  }

  private async spawnHelper(
    options: SpawnOptions,
    browser?: { sessionBrowser: boolean; profile: PermissionProfile },
  ): Promise<Experimental_SandboxProcess | WritableProcess> {
    const session = await this.ensure(options.abortSignal);
    const processes = browser?.sessionBrowser ? this.browserControls : this.helperProcesses;
    const command = browser ? [options.command] : undefined;
    if (browser?.sessionBrowser) command?.push("--session");
    const identity = processes.reserve();
    const controller = new AbortController();
    processes.markRunning(identity, { terminate: () => controller.abort(new Error("process closed")) });
    const attempt: SandboxAttempt = {
      attempt: 1,
      environmentId: "cloud",
      permissionProfile: browser?.profile ?? this.helperPermissionProfile,
      process: identity,
      abortSignal: controller.signal,
    };
    const helperSignal = options.abortSignal
      ? AbortSignal.any([controller.signal, options.abortSignal])
      : controller.signal;
    const signal = this.operationSignal(helperSignal);
    const client = this.deps.sandbox();
    let process: SandboxProcess;
    try {
      process = await client.start(
        session.id,
        {
          ...wrapLinuxCommand(attempt, "command", options, command),
          tty: false,
          binary_io: true,
          pipe_stdin: options.stdin === true,
          yield_time_ms: 0,
          // A suspended browser outlives the first command. The guest enforces each control lease's deadline.
          ...(browser?.sessionBrowser ? {} : { timeout_ms: browser ? 1_800_000 : 120_000 }),
          scope: this.scope,
          request_id: randomBytes(16).toString("hex"),
        },
        signal,
      );
    } catch (error) {
      if (processes.contains(identity)) processes.close(identity);
      throw error;
    }
    const processId = process.session_id;
    let cancelling: Promise<unknown> | undefined;
    const terminate = () => (cancelling ??= terminateProcess(client, session.id, processId, this.scope));
    const writeInput = async (data: { stdin_base64: string } | { close_stdin: true }) => {
      signal.throwIfAborted();
      if (process.termination) throw new Error("Process stdin is closed");
      await client.write(
        session.id,
        processId,
        {
          scope: this.scope,
          request_id: randomBytes(16).toString("hex"),
          chars: "",
          yield_time_ms: 0,
          stdout_offset: process.stdout_offset,
          stderr_offset: process.stderr_offset,
          ...data,
        },
        signal,
      );
    };
    let stdoutController!: ReadableStreamDefaultController<Uint8Array>;
    let stderrController!: ReadableStreamDefaultController<Uint8Array>;
    let stdoutOpen = true;
    let stderrOpen = true;
    const stdout = new ReadableStream<Uint8Array>({
      start(controller) {
        stdoutController = controller;
      },
      cancel() {
        stdoutOpen = false;
      },
    });
    const stderr = new ReadableStream<Uint8Array>({
      start(controller) {
        stderrController = controller;
      },
      cancel() {
        stderrOpen = false;
      },
    });
    const enqueue = () => {
      if (process.truncated) throw new Error("Sandbox process output exceeded its retention window");
      if (stdoutOpen && process.stdout) stdoutController.enqueue(Buffer.from(process.stdout, "base64"));
      if (stderrOpen && process.stderr) stderrController.enqueue(Buffer.from(process.stderr, "base64"));
    };
    let resolveWait!: (value: { exitCode: number }) => void;
    let rejectWait!: (reason: unknown) => void;
    const completion = new Promise<{ exitCode: number }>((resolve, reject) => {
      resolveWait = resolve;
      rejectWait = reject;
    });
    void (async () => {
      try {
        enqueue();
        while (process.termination === null) {
          process = await client.write(
            session.id,
            process.session_id,
            {
              scope: this.scope,
              request_id: randomBytes(16).toString("hex"),
              chars: "",
              yield_time_ms: 1_000,
              stdout_offset: process.stdout_offset,
              stderr_offset: process.stderr_offset,
            },
            signal,
          );
          enqueue();
        }
        const termination = process.termination;
        if (stdoutOpen) stdoutController.close();
        if (stderrOpen) stderrController.close();
        if (termination.type === "exit") resolveWait({ exitCode: termination.exit_code });
        else if (termination.type === "timeout") resolveWait({ exitCode: 124 });
        else
          rejectWait(
            new Error(termination.type === "sandbox-violation" ? "Sandbox process was denied." : termination.message),
          );
      } catch (error) {
        if (!process.termination)
          await terminate().catch((err) => logger.error({ err }, "sandbox process cancellation failed"));
        if (stdoutOpen) stdoutController.error(error);
        if (stderrOpen) stderrController.error(error);
        rejectWait(error);
      } finally {
        if (processes.contains(identity)) {
          try {
            processes.markExited(identity);
          } finally {
            processes.close(identity);
          }
        }
      }
    })();
    // A caller can consume a stream before observing wait(). Keep its rejection observable there.
    void completion.catch(() => {});
    const handle: Experimental_SandboxProcess = {
      stdout,
      stderr,
      wait: () => completion,
      kill: async () => {
        if (!process.termination) await terminate();
        // Once the guest has confirmed termination, cancellation of the
        // owner's polling request is not a second cleanup failure.
        await completion.catch((error: unknown) => {
          if (signal.aborted && (error === signal.reason || (error instanceof Error && error.name === "AbortError")))
            return;
          throw error;
        });
      },
    };
    if (!options.stdin) return handle;
    return {
      ...handle,
      stdin: new WritableStream<Uint8Array>({
        async write(bytes) {
          for (let offset = 0; offset < bytes.byteLength; offset += 49152) {
            await writeInput({ stdin_base64: Buffer.from(bytes.subarray(offset, offset + 49152)).toString("base64") });
          }
        },
        close: () => writeInput({ close_stdin: true }),
        abort: async () => {
          await handle.kill();
        },
      }),
    };
  }

  async save(candidate: string, publication: { toolCallId: string; artifactIndex: number }, signal?: AbortSignal) {
    const path = writableSandboxPath(candidate);
    const workspacePath = `/workspace/${path}`;
    if (!isValidWorkspacePath(workspacePath)) throw new Error("Invalid workspace file path.");
    // Opening restores earlier turns and records the authoritative checkout.
    const session = await this.ensure(signal);
    const baseline = (await this.deps.checkout(this.context.sessionId, this.context)).find(
      (file) => file.workspace_path === workspacePath,
    );
    if (!baseline) {
      const published = (await this.deps.files({ sessionId: this.context.sessionId })).find(
        (file) => file.workspace_state === "live" && file.workspace_path === workspacePath,
      );
      if (published) {
        throw new Error("Workspace path is already a published Session file and cannot be uploaded again.");
      }
    }
    const filename = path.split("/").at(-1)!;
    const occurrenceId = createHash("sha256")
      .update(
        JSON.stringify([
          this.context.sessionId,
          this.context.runId,
          this.context.attemptEpoch,
          publication.toolCallId,
          publication.artifactIndex,
        ]),
      )
      .digest("hex")
      .slice(0, 32);
    const effectId = createHash("sha256").update(`artifact-workspace-effect:${occurrenceId}`).digest("hex");
    const occurrence = {
      occurrenceId,
      callId: publication.toolCallId,
      artifactIndex: publication.artifactIndex,
    };
    const workspaceEffect = {
      id: effectId,
      producer: "artifact-tool" as const,
      callId: publication.toolCallId,
    };
    if (baseline) {
      const digest = await this.fileDigest(session.id, path, this.operationSignal(signal));
      const file = await this.deps.update(
        {
          sessionId: this.context.sessionId,
          fileId: baseline.id,
          expectedEtag: baseline.etag,
          workspacePath,
          expectedPathGeneration: baseline.path_generation,
          contentSha256: digest,
          operationId: effectId,
          writerType: "agent",
          writerId: this.context.runId,
          sandboxAttempt: this.context,
          workspaceEffect,
          publication: occurrence,
        },
        async (idempotencyKey, current, claim) => {
          const storage = this.deps.asset();
          const claimInput = claim;
          await storage.prepareClaim({
            ...claimInput,
            assetId: current.asset_id,
            revisionId: current.revision_id,
            kind: "strong",
          });
          await storage.activateClaim(claimInput);
          const body = await this.deps.sandbox().download(session.id, this.scope, path, this.operationSignal(signal));
          try {
            return await storage.appendRevision({
              assetId: current.asset_id,
              baseRevisionId: current.revision_id,
              ...claim,
              filename: current.filename,
              mediaType: current.mime_type,
              body,
              idempotencyKey,
              signal,
            });
          } finally {
            if (!body.locked) await body.cancel().catch(() => {});
          }
        },
      );
      return publishedFileResult(file, file.etag !== baseline.etag);
    }
    const body = await this.deps.sandbox().download(session.id, this.scope, path, this.operationSignal(signal));
    try {
      const asset = await this.deps.asset().upload({
        ...this.context,
        filename,
        mediaType: workspaceMediaType(filename),
        category: "sandbox-artifact",
        body,
        idempotencyKey: `${this.context.runId}:${occurrenceId}`,
        signal,
      });
      signal?.throwIfAborted();
      const file = await this.deps.publish({
        sessionId: this.context.sessionId,
        title: filename,
        assetId: asset.assetId,
        revisionId: asset.revisionId,
        filename: asset.filename,
        mediaType: asset.mediaType,
        sizeBytes: asset.sizeBytes,
        sha256: asset.sha256,
        idempotencyKey: `${this.context.runId}:${occurrenceId}`,
        workspacePath,
        writerType: "agent",
        writerId: this.context.runId,
        sandboxAttempt: this.context,
        workspaceEffect,
        publication: occurrence,
      });
      return publishedFileResult(file, false);
    } finally {
      if (!body.locked) await body.cancel().catch(() => {});
    }
  }

  dispose(): Promise<void> {
    return this.lease.close();
  }
}

export function requireRunSandbox(sandbox: Experimental_SandboxSession | undefined): RunSandbox {
  if (!(sandbox instanceof RunSandbox)) throw new Error("The run-scoped sandbox is not available.");
  return sandbox;
}
