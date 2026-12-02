import assert from "node:assert/strict";
import test from "node:test";

import type { ApprovalReviewDecision, ApprovalReviewer } from "./approval-reviewer.js";
import { ExecPolicy } from "./exec-policy.js";
import { ToolOrchestrator, type SandboxAttemptResult } from "./orchestrator.js";
import { compilePermissionProfile, type PermissionProfile } from "./permissions.js";
import { SessionServices } from "./session-services.js";

const workspace = compilePermissionProfile(":workspace", { workspaceRoot: "/workspace" }).profile;

/** Behavioral ports from Codex `request_permissions.rs`,
 * `request_permissions_tool.rs`, `unified_exec_stdin_approval.rs`, and the
 * approval matrix. These exercise this runtime's native AI SDK approval
 * boundary instead of reproducing Codex's Rust harness or response types. */

function reviewer(
  decision: ApprovalReviewDecision | Error,
  requests: Parameters<ApprovalReviewer["review"]>[0][] = [],
): ApprovalReviewer {
  return {
    async review(request) {
      requests.push(request);
      if (decision instanceof Error) throw decision;
      return decision;
    },
  };
}

const approved: ApprovalReviewDecision = {
  outcome: "approve",
  riskLevel: "low",
  userAuthorization: "high",
  reason: "the user explicitly requested this external update",
};

function orchestrator(permissionProfile: PermissionProfile = workspace) {
  return new ToolOrchestrator({
    authorizationMode: "ask-for-approval",
    workspacePermissionProfile: permissionProfile,
    fileSystemPolicy: { workspaceRoot: "/workspace", workingDirectory: "/workspace/work" },
    execPolicy: new ExecPolicy(),
    retryId: () => "retry-1",
  });
}

test("toolCallId admission freezes and rechecks the canonical command before execution", async () => {
  const runtime = orchestrator();
  const input = { command: "pwd", timeout_ms: 10_000, sandbox_permissions: "use_default" as const };
  assert.equal(runtime.reviewBash("call-1", input).type, "skip");
  await assert.rejects(
    runtime.runBash("call-1", { ...input, command: "whoami" }, async () => ({
      type: "exit",
      exitCode: 0,
      stdout: "",
      stderr: "",
    })),
    /changed after admission/,
  );
  await assert.rejects(
    runtime.runBash("missing", input, async () => ({ type: "exit", exitCode: 0, stdout: "", stderr: "" })),
    /was not admitted/,
  );
});

test("Bash orchestration preserves transport output retention metadata", async () => {
  const runtime = orchestrator();
  const input = { command: "large-output", timeout_ms: 10_000, sandbox_permissions: "use_default" as const };
  assert.equal(runtime.reviewBash("output-metadata", input).type, "skip");

  const result = await runtime.runBash(
    "output-metadata",
    input,
    async () =>
      ({
        type: "exit",
        exitCode: 0,
        stdout: "tail",
        stderr: "",
        outputMetadata: {
          stdout: { totalBytes: 90_000, truncated: true },
          stderr: { totalBytes: 0, truncated: false },
        },
      }) as SandboxAttemptResult & {
        outputMetadata: {
          stdout: { totalBytes: number; truncated: boolean };
          stderr: { totalBytes: number; truncated: boolean };
        };
      },
  );

  assert.deepEqual((result as typeof result & { outputMetadata?: unknown }).outputMetadata, {
    stdout: { totalBytes: 90_000, truncated: true },
    stderr: { totalBytes: 0, truncated: false },
  });
});

test("a typed denial binds one fresh approved retry to the same command and violation", async () => {
  const runtime = orchestrator();
  const initial = {
    command: "curl https://api.example.com",
    timeout_ms: 10_000,
    sandbox_permissions: "use_default" as const,
  };
  runtime.reviewBash("first", initial);
  const denied = await runtime.runBash("first", initial, async (attempt): Promise<SandboxAttemptResult> => {
    assert.equal(attempt.sandboxed, true);
    return {
      type: "sandbox-violation",
      stdout: "",
      stderr: "network denied",
      violation: { type: "network", host: "api.example.com", port: 443, protocol: "https" },
    };
  });
  assert.equal(denied.termination.type, "sandbox-violation");
  if (denied.termination.type !== "sandbox-violation") throw new Error("expected denial");

  assert.deepEqual(
    runtime.reviewBash("overbroad-retry", {
      ...initial,
      retry_of: denied.termination.retryId,
      sandbox_permissions: "with_additional_permissions",
      additional_permissions: {
        network: { enabled: true as const },
        file_system: { read: ["/tmp/unrelated"] },
      },
    }),
    {
      type: "forbidden",
      reason: "sandbox retry must request only the authority reported by the denial",
    },
  );
  assert.deepEqual(
    runtime.reviewBash("global-network", {
      ...initial,
      retry_of: denied.termination.retryId,
      sandbox_permissions: "require_escalated",
    }),
    {
      type: "forbidden",
      reason: "network denial retries must retain filesystem isolation",
    },
  );

  const retry = {
    ...initial,
    retry_of: denied.termination.retryId,
    sandbox_permissions: "with_additional_permissions" as const,
    additional_permissions: {
      network: { enabled: true as const },
    },
  };
  assert.equal(runtime.reviewBash("retry", retry).type, "needs-human-approval");
  const completed = await runtime.runBash("retry", retry, async (attempt) => {
    assert.equal(attempt.attempt, 2);
    assert.equal(attempt.sandboxed, true);
    assert.deepEqual(attempt.permissionProfile.type === "managed" && attempt.permissionProfile.network, {
      type: "enabled",
    });
    return { type: "exit", exitCode: 0, stdout: "ok", stderr: "" };
  });
  assert.equal(completed.termination.type, "exit");
  runtime.reviewBash("replay", retry);
  await assert.rejects(
    runtime.runBash("replay", retry, async () => ({ type: "exit", exitCode: 0, stdout: "", stderr: "" })),
    /already consumed/,
  );
});

test("a malformed persisted retry consumes its claimed denial lineage", () => {
  const original = { command: "curl https://api.example.com", sandbox_permissions: "use_default" as const };
  const retry = {
    ...original,
    retry_of: "retry-1",
    sandbox_permissions: "with_additional_permissions" as const,
    additional_permissions: {
      network: { enabled: true as const },
    },
  };
  const runtime = new ToolOrchestrator({
    authorizationMode: "ask-for-approval",
    workspacePermissionProfile: workspace,
    fileSystemPolicy: { workspaceRoot: "/workspace", workingDirectory: "/workspace/work" },
    execPolicy: new ExecPolicy(),
    continuation: {
      id: "assistant",
      role: "assistant",
      parts: [
        {
          type: "tool-bash",
          toolCallId: "original",
          state: "output-available",
          input: original,
          output: {
            ok: false,
            status: "partial",
            error: { code: "SANDBOX_DENIED", message: "denied", retryable: true },
            data: {
              termination: {
                type: "sandbox-violation",
                retryId: "retry-1",
                violation: { type: "network", host: "api.example.com", protocol: "https", port: 443 },
              },
            },
          },
        },
        {
          type: "tool-bash",
          toolCallId: "approved-retry",
          state: "approval-responded",
          input: retry,
          approval: { id: "approval", approved: true },
        },
        {
          type: "tool-bash",
          toolCallId: "malformed-retry",
          state: "output-denied",
          input: { ...retry, justification: "Invalid with additional permissions." },
          approval: { id: "automatic", approved: false, isAutomatic: true },
        },
      ],
    },
  });

  assert.equal(runtime.reviewBash("approved-retry", { ...retry, timeout_ms: 1_800_000 }).type, "forbidden");
});

test("retry keeps the sandbox when the base profile contains denied reads", async () => {
  const base: PermissionProfile = {
    type: "managed",
    fileSystem: {
      type: "restricted",
      entries: [
        { path: "/", access: "read" },
        { path: "/workspace", access: "write" },
        { path: "/private", access: "deny" },
      ],
    },
    network: { type: "restricted" },
  };
  const runtime = orchestrator(base);
  const first = { command: "tool", timeout_ms: 10_000, sandbox_permissions: "use_default" as const };
  runtime.reviewBash("first", first);
  const denied = await runtime.runBash("first", first, async () => ({
    type: "sandbox-violation",
    stdout: "",
    stderr: "write denied",
    violation: { type: "file-system", operation: "write", path: "/workspace/out" },
  }));
  if (denied.termination.type !== "sandbox-violation") throw new Error("expected denial");
  const retry = {
    ...first,
    retry_of: denied.termination.retryId,
    sandbox_permissions: "require_escalated" as const,
  };
  assert.deepEqual(
    runtime.reviewBash("mixed-authority", {
      ...first,
      retry_of: denied.termination.retryId,
      sandbox_permissions: "with_additional_permissions",
      additional_permissions: {
        file_system: { write: ["/workspace/out"] },
        network: { enabled: true },
      },
    }),
    {
      type: "forbidden",
      reason: "sandbox retry must request only the authority reported by the denial",
    },
  );
  runtime.reviewBash("retry", retry);
  await runtime.runBash("retry", retry, async (attempt) => {
    assert.equal(attempt.sandboxed, true);
    assert.deepEqual(attempt.permissionProfile, {
      type: "managed",
      fileSystem: {
        type: "restricted",
        entries: [
          { path: "/", access: "write" },
          { path: "/private", access: "deny" },
        ],
      },
      network: { type: "restricted" },
    });
    return { type: "exit", exitCode: 0, stdout: "", stderr: "" };
  });
});

test("file admission derives exact workspace authority and freezes every patch path", async () => {
  const runtime = orchestrator();
  const input = "*** Begin Patch\n*** Update File: src/a.ts\n*** Move to: src/b.ts\n@@\n-old\n+new\n*** End Patch";
  assert.equal(runtime.reviewFileTool("patch-1", "apply_patch", input).type, "skip");
  await runtime.runFileTool("patch-1", "apply_patch", input, async (authority) => {
    assert.deepEqual(authority.accesses, [
      { path: "/workspace/work/src/a.ts", access: "write" },
      { path: "/workspace/work/src/b.ts", access: "write" },
    ]);
    assert.equal(authority.process.processId, 1);
    assert.equal(authority.abortSignal.aborted, false);
    return "ok";
  });
  await assert.rejects(
    runtime.runFileTool("patch-1", "apply_patch", input, async () => "replayed"),
    /was not admitted/,
  );
});

test("file approval can add one exact write without weakening a denied read", async () => {
  const readOnly = compilePermissionProfile(":read-only", { workspaceRoot: "/workspace" }).profile;
  const runtime = orchestrator(readOnly);
  const input = {
    path: "notes.txt",
    content: "new",
    mode: "create" as const,
  };
  assert.equal(runtime.reviewFileTool("write-1", "write_file", input).type, "needs-human-approval");
  await runtime.runFileTool("write-1", "write_file", input, async (authority) => {
    assert.deepEqual(authority.accesses, [{ path: "/workspace/work/notes.txt", access: "write" }]);
    assert.deepEqual(authority.permissionProfile.type === "managed" && authority.permissionProfile.fileSystem, {
      type: "restricted",
      entries: [
        { path: "/", access: "read" },
        { path: "/workspace/work/notes.txt", access: "write" },
      ],
    });
    return "ok";
  });

  const denied = orchestrator({
    type: "managed",
    fileSystem: {
      type: "restricted",
      entries: [
        { path: "/", access: "read" },
        { path: "/workspace", access: "write" },
        { path: "/workspace/private", access: "deny" },
      ],
    },
    network: { type: "restricted" },
  });
  assert.deepEqual(denied.reviewFileTool("read-1", "read_file", { path: "/workspace/private/secret" }), {
    type: "forbidden",
    reason: "file access is denied by the active permission profile",
  });
});

test("an approved permission request grants filesystem and network authority only for the logical turn", async () => {
  const readOnly = compilePermissionProfile(":read-only", { workspaceRoot: "/workspace" }).profile;
  const runtime = orchestrator(readOnly);
  const request = {
    file_system: { write: ["/workspace/work/notes.txt"] },
    network: { enabled: true as const },
    justification: "Write the requested note and fetch the approved API.",
    scope: "turn" as const,
  };

  assert.equal(runtime.reviewPermissionRequest("grant", request).type, "needs-human-approval");
  assert.deepEqual(runtime.grantPermissions("grant", request), { scope: "turn", permissions: request });
  assert.equal(
    runtime.reviewFileTool("write", "write_file", {
      path: "notes.txt",
      content: "approved",
      mode: "create",
    }).type,
    "skip",
  );
  const command = {
    command: "curl https://api.example.com",
    sandbox_permissions: "use_default" as const,
  };
  assert.equal(runtime.reviewBash("curl", command).type, "skip");
  await runtime.runBash("curl", command, async (attempt) => {
    assert.deepEqual(attempt.permissionProfile.type === "managed" && attempt.permissionProfile.network, {
      type: "enabled",
    });
    return { type: "exit", exitCode: 0, stdout: "", stderr: "" };
  });

  const fresh = orchestrator(readOnly);
  assert.equal(fresh.reviewBash("fresh", command).type, "skip");
  await fresh.runBash("fresh", command, async (attempt) => {
    assert.deepEqual(attempt.permissionProfile.type === "managed" && attempt.permissionProfile.network, {
      type: "restricted",
    });
    return { type: "exit", exitCode: 0, stdout: "", stderr: "" };
  });
});

test("a partial turn grant authorizes only the approved path and expires at the next turn", async () => {
  const readOnly = compilePermissionProfile(":read-only", { workspaceRoot: "/workspace" }).profile;
  const services = new SessionServices();
  const first = new ToolOrchestrator({
    authorizationMode: "ask-for-approval",
    workspacePermissionProfile: readOnly,
    sessionServices: services,
    fileSystemPolicy: { workspaceRoot: "/workspace", workingDirectory: "/workspace" },
  });
  const request = {
    file_system: { write: ["/workspace/approved"] },
    justification: "Write the selected result.",
    scope: "turn" as const,
  };
  assert.equal(first.reviewPermissionRequest("partial-grant", request).type, "needs-human-approval");
  first.grantPermissions("partial-grant", request);
  assert.equal(
    first.reviewFileTool("approved", "write_file", {
      path: "/workspace/approved/result.txt",
      content: "done",
      mode: "create",
    }).type,
    "skip",
  );
  assert.equal(
    first.reviewFileTool("sibling", "write_file", {
      path: "/workspace/other/result.txt",
      content: "not granted",
      mode: "create",
    }).type,
    "needs-human-approval",
  );

  const nextTurn = new ToolOrchestrator({
    authorizationMode: "ask-for-approval",
    workspacePermissionProfile: readOnly,
    sessionServices: services,
    fileSystemPolicy: { workspaceRoot: "/workspace", workingDirectory: "/workspace" },
  });
  assert.equal(
    nextTurn.reviewFileTool("expired", "write_file", {
      path: "/workspace/approved/result.txt",
      content: "expired",
      mode: "overwrite",
    }).type,
    "needs-human-approval",
  );
  await services.close();
});

test("filesystem grants never preapprove a dangerous command", () => {
  const readOnly = compilePermissionProfile(":read-only", { workspaceRoot: "/workspace" }).profile;
  for (const scope of ["turn", "session"] as const) {
    const runtime = new ToolOrchestrator({
      authorizationMode: "risk-based-approval",
      workspacePermissionProfile: readOnly,
      fileSystemPolicy: { workspaceRoot: "/workspace", workingDirectory: "/workspace" },
    });
    const request = {
      file_system: { write: ["/workspace/recordings"] },
      justification: "Update recordings.",
      scope,
    };
    assert.equal(runtime.reviewPermissionRequest(`grant-${scope}`, request).type, "needs-approval");
    runtime.grantPermissions(`grant-${scope}`, request);
    assert.deepEqual(
      runtime.reviewBash(`delete-${scope}`, {
        command: "rm -f /workspace/recordings/recording.mp4",
        sandbox_permissions: "use_default",
      }),
      { type: "needs-human-approval", reason: "forced deletion requires explicit review" },
    );
  }
});

test("a redundant turn permission request is a no-op instead of an approval prompt", () => {
  const runtime = orchestrator();
  const request = {
    file_system: { read: ["/workspace"] },
    justification: "Read the existing workspace.",
    scope: "turn" as const,
  };
  assert.deepEqual(runtime.reviewPermissionRequest("redundant", request), {
    type: "skip",
    bypassSandbox: false,
    reason: null,
  });
  assert.deepEqual(runtime.grantPermissions("redundant", request), { scope: "turn", permissions: request });
});

test("session permission grants are reused by later turns without another approval", async () => {
  const readOnly = compilePermissionProfile(":read-only", { workspaceRoot: "/workspace" }).profile;
  const services = new SessionServices();
  const first = new ToolOrchestrator({
    authorizationMode: "ask-for-approval",
    workspacePermissionProfile: readOnly,
    sessionServices: services,
    fileSystemPolicy: { workspaceRoot: "/", workingDirectory: "/workspace" },
  });
  const request = {
    file_system: { write: ["/private/tmp/run-002"] },
    justification: "Use the evaluation directory for this session.",
    scope: "session" as const,
  };
  assert.equal(first.reviewPermissionRequest("grant", request).type, "needs-human-approval");
  assert.deepEqual(first.grantPermissions("grant", request), { scope: "session", permissions: request });

  const later = new ToolOrchestrator({
    authorizationMode: "ask-for-approval",
    workspacePermissionProfile: readOnly,
    sessionServices: services,
    fileSystemPolicy: { workspaceRoot: "/", workingDirectory: "/workspace" },
  });
  assert.equal(
    later.reviewFileTool("write", "write_file", {
      path: "/private/tmp/run-002/result.txt",
      content: "done",
      mode: "create",
    }).type,
    "skip",
  );
  await services.close();

  const restored = new ToolOrchestrator({
    authorizationMode: "ask-for-approval",
    workspacePermissionProfile: readOnly,
    permissionHistory: [
      {
        id: "assistant-grant",
        role: "assistant",
        parts: [
          {
            type: "tool-request_permissions",
            toolCallId: "grant",
            state: "output-available",
            input: request,
            approval: { id: "permission-approval", approved: true },
            output: { ok: true, status: "completed", data: { scope: "session", permissions: request } },
          },
        ],
      },
    ],
    fileSystemPolicy: { workspaceRoot: "/", workingDirectory: "/workspace" },
  });
  assert.equal(
    restored.reviewFileTool("restored-write", "write_file", {
      path: "/private/tmp/run-002/restored.txt",
      content: "done",
      mode: "create",
    }).type,
    "skip",
  );
  await restored.close();
});

test("permission grants restore from the committed assistant journal and fail closed when malformed", () => {
  const readOnly = compilePermissionProfile(":read-only", { workspaceRoot: "/workspace" }).profile;
  const request = {
    network: { enabled: true as const },
    justification: "Use the approved API.",
    scope: "turn" as const,
  };
  const continuation = {
    id: "assistant",
    role: "assistant" as const,
    parts: [
      {
        type: "tool-request_permissions" as const,
        toolCallId: "grant",
        state: "output-available" as const,
        input: request,
        output: { ok: true, status: "completed", data: { scope: "turn", permissions: request } },
      },
    ],
  };
  const restored = new ToolOrchestrator({
    authorizationMode: "ask-for-approval",
    workspacePermissionProfile: readOnly,
    continuation,
  });
  const command = { command: "curl https://api.example.com", sandbox_permissions: "use_default" as const };
  assert.equal(restored.reviewBash("curl", command).type, "skip");

  assert.throws(
    () =>
      new ToolOrchestrator({
        authorizationMode: "ask-for-approval",
        workspacePermissionProfile: readOnly,
        continuation: {
          ...continuation,
          parts: [
            {
              ...continuation.parts[0],
              output: { ok: true, status: "completed", data: { scope: "turn", permissions: { scope: "turn" } } },
            },
          ],
        },
      }),
    /persisted permission grant is invalid/,
  );
});

test("risk-based mode routes permission expansion through approval", () => {
  const runtime = new ToolOrchestrator({
    authorizationMode: "risk-based-approval",
    workspacePermissionProfile: workspace,
  });
  assert.deepEqual(
    runtime.reviewPermissionRequest("grant", {
      network: { enabled: true as const },
      justification: "Use the API.",
      scope: "turn",
    }),
    { type: "needs-approval", reason: "Use the API." },
  );
});

test("hosts without a network capability reject network grants but keep file grants available", () => {
  const runtime = new ToolOrchestrator({
    authorizationMode: "ask-for-approval",
    workspacePermissionProfile: workspace,
    networkPermissionRequests: "unsupported",
  });
  const network = {
    network: { enabled: true as const },
    justification: "Use the API.",
    scope: "turn" as const,
  };
  assert.deepEqual(runtime.reviewPermissionRequest("network", network), {
    type: "forbidden",
    reason: "this execution host cannot grant network access",
  });
  assert.deepEqual(
    runtime.reviewBash("network-command", {
      command: "curl https://api.example.com",
      sandbox_permissions: "with_additional_permissions",
      additional_permissions: network,
    }),
    { type: "forbidden", reason: "this execution host cannot grant network access" },
  );
  assert.equal(
    runtime.reviewPermissionRequest("file", {
      file_system: { read: ["/tmp/input.txt"] },
      justification: "Read the selected input.",
      scope: "turn",
    }).type,
    "needs-human-approval",
  );
});

test("turn permission requests cannot weaken protected or immutable file roots", () => {
  const protectedProfile: PermissionProfile = {
    type: "managed",
    fileSystem: {
      type: "restricted",
      entries: [
        { path: "/", access: "read" },
        { path: "/workspace", access: "write" },
        { path: "/workspace/sources", access: "read" },
        { path: "/workspace/.control", access: "deny" },
      ],
    },
    network: { type: "restricted" },
  };
  const runtime = new ToolOrchestrator({
    authorizationMode: "ask-for-approval",
    workspacePermissionProfile: protectedProfile,
    fileSystemPolicy: {
      workspaceRoot: "/workspace",
      workingDirectory: "/workspace",
      immutableWriteRoots: ["/workspace/sources"],
    },
  });
  assert.deepEqual(
    runtime.reviewPermissionRequest("source-write", {
      file_system: { write: ["/workspace/sources/new.txt"] },
      justification: "Change an imported source.",
      scope: "turn",
    }),
    {
      type: "forbidden",
      reason: "additional write permission overlaps an immutable path: /workspace/sources/new.txt",
    },
  );
  assert.deepEqual(
    runtime.reviewPermissionRequest("control-read", {
      file_system: { read: ["/workspace/.control/token"] },
      justification: "Inspect runtime control data.",
      scope: "turn",
    }),
    {
      type: "forbidden",
      reason: "additional permissions overlap a protected path: /workspace/.control/token",
    },
  );
  assert.deepEqual(
    runtime.reviewBash("source-command", {
      command: "touch /workspace/sources/new.txt",
      sandbox_permissions: "with_additional_permissions",
      additional_permissions: { file_system: { write: ["/workspace/sources/new.txt"] } },
    }),
    {
      type: "forbidden",
      reason: "additional write permission overlaps an immutable path: /workspace/sources/new.txt",
    },
  );
});

test("file admission uses the most specific path rule like the platform sandboxes", () => {
  const runtime = orchestrator({
    type: "managed",
    fileSystem: {
      type: "restricted",
      entries: [
        { path: "/", access: "read" },
        { path: "/workspace/private", access: "deny" },
        { path: "/workspace/private/public", access: "write" },
      ],
    },
    network: { type: "restricted" },
  });

  assert.equal(
    runtime.reviewFileTool("public", "write_file", {
      path: "/workspace/private/public/notes.txt",
      content: "visible",
      mode: "create",
    }).type,
    "skip",
  );
  assert.deepEqual(runtime.reviewFileTool("private", "read_file", { path: "/workspace/private/secret" }), {
    type: "forbidden",
    reason: "file access is denied by the active permission profile",
  });
});

test("file tools preserve immutable host paths while allowing profile-governed paths outside the cwd", () => {
  const runtime = new ToolOrchestrator({
    authorizationMode: "ask-for-approval",
    workspacePermissionProfile: workspace,
    fileSystemPolicy: {
      workspaceRoot: "/",
      workingDirectory: "/workspace/work",
      immutableWriteRoots: ["/workspace/sources"],
    },
  });
  assert.deepEqual(
    runtime.reviewFileTool("source", "write_file", {
      path: "/workspace/sources/input.txt",
      content: "no",
      mode: "create",
    }),
    { type: "forbidden", reason: "file mutations cannot target a host-protected path" },
  );
  assert.deepEqual(runtime.reviewFileTool("outside", "read_file", { path: "../../etc/passwd" }), {
    type: "skip",
    bypassSandbox: false,
    reason: null,
  });
});

test("closing the orchestrator aborts an admitted file operation and rejects its late result", async () => {
  const runtime = orchestrator();
  const input = { path: "notes.txt" };
  assert.equal(runtime.reviewFileTool("read-1", "read_file", input).type, "skip");
  let release!: () => void;
  let signal: AbortSignal | undefined;
  const running = runtime.runFileTool("read-1", "read_file", input, async (authority) => {
    signal = authority.abortSignal;
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return "late";
  });
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
  runtime.close();
  assert.equal(signal?.aborted, true);
  release();
  await assert.rejects(running, /process 1 closed/);
});

test("ask-for-approval does not interrupt public reads but still guards external writes", async () => {
  const runtime = orchestrator();
  const policy = {
    capability: "search",
    trust: "open-world",
    execution: "inline",
    source: "builtin",
  } as const;

  assert.equal(
    await runtime.toolApproval({
      toolCall: {
        toolCallId: "web-read",
        toolName: "web_fetch",
        input: { url: "https://example.com" },
        toolMetadata: { agent: { ...policy, effect: "read" } },
      },
      messages: [],
    } as never),
    "not-applicable",
  );
  assert.deepEqual(
    await runtime.toolApproval({
      toolCall: {
        toolCallId: "external-write",
        toolName: "external_write",
        input: {},
        toolMetadata: { agent: { ...policy, effect: "write" } },
      },
      messages: [],
    } as never),
    { type: "user-approval", reason: "tool acts on an open-world target" },
  );
});

test("risk-based approval delegates reviewable actions to one independent reviewer decision", async () => {
  const requests: Parameters<ApprovalReviewer["review"]>[0][] = [];
  const runtime = new ToolOrchestrator({
    authorizationMode: "risk-based-approval",
    workspacePermissionProfile: workspace,
    approvalReviewer: reviewer(approved, requests),
  });
  const call = {
    toolCall: {
      toolCallId: "external-write",
      toolName: "external_write",
      input: { target: "issue-123" },
      toolMetadata: {
        agent: {
          capability: "external",
          effect: "write",
          trust: "open-world",
          execution: "inline",
          source: "builtin",
        },
      },
    },
    messages: [{ role: "user", content: "Update issue 123" }],
  } as never;
  const first = await runtime.toolApproval(call);
  const repeated = await runtime.toolApproval(call);

  assert.deepEqual(first, { type: "approved", reason: approved.reason });
  assert.deepEqual(repeated, first);
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0], {
    toolCallId: "external-write",
    category: "external-side-effect",
    reason: "tool acts on an open-world target",
    action: { toolName: "external_write", input: { target: "issue-123" } },
    messages: [{ role: "user", content: "Update issue 123" }],
  });
  assert.equal(Object.isFrozen(requests[0]?.action), true);
  assert.equal(Object.isFrozen(requests[0]?.action.input), true);
});

test("risk-based reviewer can deny or escalate a reviewable action", async () => {
  const call = {
    toolCall: {
      toolCallId: "external-write",
      toolName: "external_write",
      input: {},
      toolMetadata: {
        agent: {
          capability: "external",
          effect: "write",
          trust: "open-world",
          execution: "inline",
          source: "builtin",
        },
      },
    },
    messages: [],
  } as never;
  for (const [outcome, expected] of [
    ["deny", "denied"],
    ["escalate", "user-approval"],
  ] as const) {
    const runtime = new ToolOrchestrator({
      authorizationMode: "risk-based-approval",
      workspacePermissionProfile: workspace,
      approvalReviewer: reviewer({
        outcome,
        riskLevel: "high",
        userAuthorization: "low",
        reason: `${outcome} this action`,
      }),
    });
    const decision = await runtime.toolApproval(call);
    assert.deepEqual(decision, { type: expected, reason: `${outcome} this action` });
  }
});

test("risk-based reviewer failure is denied closed", async () => {
  const runtime = new ToolOrchestrator({
    authorizationMode: "risk-based-approval",
    workspacePermissionProfile: workspace,
    approvalReviewer: reviewer(new Error("review service unavailable")),
  });
  const decision = await runtime.toolApproval({
    toolCall: {
      toolCallId: "external-write",
      toolName: "external_write",
      input: {},
      toolMetadata: {
        agent: {
          capability: "external",
          effect: "write",
          trust: "open-world",
          execution: "inline",
          source: "builtin",
        },
      },
    },
    messages: [],
  } as never);

  assert.deepEqual(decision, {
    type: "denied",
    reason: "automatic risk review failed: reviewer unavailable",
  });
});

test("risk-based MCP review uses the independent reviewer with the MCP category", async () => {
  const requests: Parameters<ApprovalReviewer["review"]>[0][] = [];
  const runtime = new ToolOrchestrator({
    authorizationMode: "risk-based-approval",
    workspacePermissionProfile: workspace,
    approvalReviewer: reviewer(approved, requests),
  });
  const decision = await runtime.toolApproval({
    toolCall: {
      toolCallId: "mcp-write",
      toolName: "mcp__tracker__update_issue",
      input: { issue: 123 },
      toolMetadata: {
        agent: {
          capability: "external",
          effect: "write",
          trust: "open-world",
          execution: "inline",
          source: "mcp",
        },
      },
    },
    messages: [{ role: "user", content: "Update issue 123" }],
  } as never);

  assert.deepEqual(decision, { type: "approved", reason: approved.reason });
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.category, "mcp-tool");
});

test("human-only dangerous command admission bypasses the automatic reviewer", async () => {
  const requests: Parameters<ApprovalReviewer["review"]>[0][] = [];
  const runtime = new ToolOrchestrator({
    authorizationMode: "risk-based-approval",
    workspacePermissionProfile: workspace,
    approvalReviewer: reviewer(approved, requests),
    execPolicy: new ExecPolicy(),
  });
  const decision = await runtime.toolApproval({
    toolCall: {
      toolCallId: "forced-delete",
      toolName: "bash",
      input: { command: "rm -rf ./build", sandbox_permissions: "use_default" },
    },
    messages: [{ role: "user", content: "Clean generated output" }],
  } as never);

  assert.deepEqual(decision, { type: "user-approval", reason: "forced deletion requires explicit review" });
  assert.equal(requests.length, 0);
});

test("retained terminal input is re-reviewed before delivery under the mode that launched it", async () => {
  for (const authorizationMode of ["ask-for-approval", "risk-based-approval", "full-access"] as const) {
    const requests: Parameters<ApprovalReviewer["review"]>[0][] = [];
    const runtime = new ToolOrchestrator({
      authorizationMode,
      workspacePermissionProfile: workspace,
      approvalReviewer: reviewer(approved, requests),
    });
    const started = await runtime.commandSessions.start(
      { tty: true, reviewInput: true, yieldMs: 1, tokens: 100 },
      async (io) => {
        await new Promise<void>((resolve) => {
          io.signal.addEventListener("abort", () => resolve(), { once: true });
        });
        return { stdout: "", stderr: "", termination: { type: "exit", exitCode: 1 } };
      },
    );
    const decision = await runtime.toolApproval({
      toolCall: {
        toolCallId: `stdin-${authorizationMode}`,
        toolName: "bash",
        input: { session_id: started.output.session_id, stdin: "yes\n" },
      },
      messages: [{ role: "user", content: "Continue the approved command" }],
    } as never);
    const expected =
      authorizationMode === "ask-for-approval"
        ? "user-approval"
        : authorizationMode === "risk-based-approval"
          ? "approved"
          : "not-applicable";
    assert.equal(typeof decision === "object" ? decision.type : decision, expected);
    assert.equal(requests.length, authorizationMode === "risk-based-approval" ? 1 : 0);
    assert.equal(requests[0]?.category, authorizationMode === "risk-based-approval" ? "terminal-input" : undefined);
    await runtime.close();
  }
});

test("safe retained terminal polling and input do not manufacture an approval", async () => {
  const runtime = orchestrator();
  const started = await runtime.commandSessions.start(
    { tty: true, reviewInput: false, yieldMs: 1, tokens: 100 },
    async (io) => {
      await new Promise<void>((resolve) => {
        io.signal.addEventListener("abort", () => resolve(), { once: true });
      });
      return { stdout: "", stderr: "", termination: { type: "exit", exitCode: 1 } };
    },
  );
  for (const input of [
    { session_id: started.output.session_id },
    { session_id: started.output.session_id, stdin: "continue\n" },
  ]) {
    assert.equal(
      await runtime.toolApproval({
        toolCall: { toolCallId: JSON.stringify(input), toolName: "bash", input },
        messages: [],
      } as never),
      "not-applicable",
    );
  }
  await runtime.close();
});

test("changing authorization mode revokes retained terminals and stale admissions", async () => {
  const runtime = orchestrator();
  const started = await runtime.commandSessions.start(
    { tty: true, reviewInput: true, yieldMs: 1, tokens: 100 },
    async (io) => {
      await new Promise<void>((resolve) => {
        io.signal.addEventListener("abort", () => resolve(), { once: true });
      });
      return { stdout: "", stderr: "", termination: { type: "exit", exitCode: 1 } };
    },
  );
  const stale = { command: "rm -rf build", sandbox_permissions: "use_default" as const };
  assert.equal(runtime.reviewBash("stale", stale).type, "needs-human-approval");

  await runtime.activateAuthorizationMode("full-access");
  await assert.rejects(
    runtime.commandSessions.write(started.output.session_id!, "yes\n", "write", 1, 1),
    /Unknown process/u,
  );
  await assert.rejects(
    runtime.runBash("stale", stale, async () => ({ type: "exit", exitCode: 0, stdout: "", stderr: "" })),
    /was not admitted/u,
  );
  assert.deepEqual(runtime.reviewBash("fresh", stale), { type: "skip", bypassSandbox: false, reason: null });
  await runtime.close();
});

test("only full access skips MCP review, including for plugins with unknown effects", async () => {
  const mcp = { capability: "external", trust: "open-world", execution: "inline", source: "mcp", effect: "unknown" };
  const call = {
    type: "tool-call",
    dynamic: true,
    toolCallId: "plugin-call",
    toolName: "mcp__plugin__action",
    toolMetadata: { agent: mcp },
    input: {},
  } as const;
  const context = { messages: [], tools: undefined, toolsContext: {}, runtimeContext: {} };
  for (const [authorizationMode, expected] of [
    ["full-access", "not-applicable"],
    ["ask-for-approval", "user-approval"],
    ["risk-based-approval", "user-approval"],
  ] as const) {
    const runtime = new ToolOrchestrator({ authorizationMode, workspacePermissionProfile: workspace });
    const decision = await runtime.toolApproval({ ...context, toolCall: call });
    assert.equal(typeof decision === "object" ? decision.type : decision, expected);
  }

  const readCall = {
    ...call,
    toolCallId: "plugin-read",
    toolMetadata: { agent: { ...mcp, effect: "read", trust: "private-untrusted" } },
  } as const;
  const interactive = new ToolOrchestrator({
    authorizationMode: "ask-for-approval",
    workspacePermissionProfile: workspace,
  });
  assert.equal(await interactive.toolApproval({ ...context, toolCall: readCall }), "not-applicable");
  const runtime = new ToolOrchestrator({
    authorizationMode: "full-access",
    workspacePermissionProfile: workspace,
  });
  for (const toolMetadata of [undefined, { agent: { ...mcp, source: "builtin" } }]) {
    const decision = await runtime.toolApproval({ ...context, toolCall: { ...call, toolMetadata } });
    assert.equal(typeof decision === "object" ? decision.type : decision, "not-applicable");
  }
});
