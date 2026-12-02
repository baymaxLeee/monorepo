import {
  ToolOrchestrator,
  type SandboxViolation,
  createExecutionHostManifests,
  createUploadArtifactsTool,
  canonicalizeShellCommand,
  type ExecutionEnvironment,
  clonePermissionProfile,
  compilePermissionProfile,
  permissionProfileForAuthorizationMode,
  permissionProfileIdForAuthorizationMode,
  permissionProfileSummary,
  type AuthorizationMode,
  type ApprovalReviewer,
  type PermissionProfile,
} from "@repo/agent-runtime";
import type { UIMessage } from "ai";

import { artifactToolContextSchema } from "../tools/context.js";
import { requireRunSandbox } from "./cloud-sandbox.js";

export const CLOUD_EXECUTION_ENVIRONMENT = {
  location: "cloud",
  workspace: {
    root: "/workspace",
    access: "read-write",
    isolation: "ephemeral",
    persistence: "session",
    externalSources: "read-only",
  },
  network: { access: "restricted", protocols: ["http", "https"] },
  process: { shell: true, lifetime: "turn", backgroundServices: "turn-scoped" },
  deliverables: "session-file",
  permissions: { profileId: ":workspace", enforcement: "managed", authorizationMode: "ask-for-approval" },
} as const satisfies ExecutionEnvironment;

function cloudWorkspacePermissionProfile(): PermissionProfile {
  const profile = compilePermissionProfile(":workspace", { workspaceRoot: "/workspace" }).profile;
  if (profile.type === "managed" && profile.fileSystem.type === "restricted") {
    profile.fileSystem.entries.push(
      { path: "/workspace/sources", access: "read" },
      { path: "/workspace/.home", access: "deny" },
      { path: "/run/output", access: "read" },
      { path: "/run/control", access: "deny" },
      { path: "/run/egress", access: "deny" },
    );
  }
  return clonePermissionProfile(profile);
}

function networkViolationHint(command: string): SandboxViolation | undefined {
  const canonical = canonicalizeShellCommand(command);
  if (!canonical.analyzable) return undefined;
  for (const token of canonical.commands.flat()) {
    try {
      const url = new URL(token);
      if (url.protocol !== "http:" && url.protocol !== "https:") continue;
      return {
        type: "network",
        host: url.hostname,
        port: url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80,
        protocol: url.protocol === "https:" ? "https" : "http",
      };
    } catch {
      // Non-URL argv tokens do not describe a network authority.
    }
  }
  return undefined;
}

export async function createCloudToolAdapters(
  authorizationMode: AuthorizationMode = "ask-for-approval",
  continuation?: UIMessage,
  permissionHistory?: readonly UIMessage[],
  approvalReviewer?: ApprovalReviewer,
) {
  const workspacePermissionProfile = cloudWorkspacePermissionProfile();
  const permissionProfile = permissionProfileForAuthorizationMode(authorizationMode, workspacePermissionProfile);
  const environment: ExecutionEnvironment = {
    ...CLOUD_EXECUTION_ENVIRONMENT,
    permissions: {
      profileId: permissionProfileIdForAuthorizationMode(authorizationMode),
      enforcement: permissionProfileSummary(permissionProfile),
      authorizationMode,
    },
  };
  const orchestrator = new ToolOrchestrator({
    authorizationMode,
    workspacePermissionProfile,
    networkPermissionRequests: "enabled",
    continuation,
    permissionHistory,
    approvalReviewer,
    fileSystemPolicy: {
      workspaceRoot: "/workspace",
      workingDirectory: "/workspace/work",
      immutableWriteRoots: ["/workspace/sources", "/workspace/.home"],
    },
  });
  const manifests = createExecutionHostManifests(
    {
      environment,
      orchestrator,
      run: async (input, attempt, options, io) => {
        options.abortSignal?.throwIfAborted();
        return requireRunSandbox(options.experimental_sandbox).runAttempt(attempt, {
          command: input.command,
          shell: input.shell,
          login: input.login,
          io,
          workingDirectory: input.workdir ?? "/workspace/work",
          abortSignal: options.abortSignal,
          violationHint: networkViolationHint(input.command),
        });
      },
      files: {
        readText: (input, authority, options) =>
          requireRunSandbox(options.experimental_sandbox).readTextSnapshot({
            path: input.path,
            abortSignal: options.abortSignal
              ? AbortSignal.any([options.abortSignal, authority.abortSignal])
              : authority.abortSignal,
          }),
        writeText: (input, authority, options) =>
          requireRunSandbox(options.experimental_sandbox).writeTextFileConditional({
            ...input,
            abortSignal: options.abortSignal
              ? AbortSignal.any([options.abortSignal, authority.abortSignal])
              : authority.abortSignal,
          }),
        deleteFile: (input, authority, options) =>
          requireRunSandbox(options.experimental_sandbox).deleteTextFile({
            ...input,
            abortSignal: options.abortSignal
              ? AbortSignal.any([options.abortSignal, authority.abortSignal])
              : authority.abortSignal,
          }),
      },
      refreshSources: (options) => requireRunSandbox(options.experimental_sandbox).refresh(options.abortSignal),
    },
    { contextSchema: artifactToolContextSchema },
  );
  manifests.push(
    createUploadArtifactsTool(
      (input, options) =>
        requireRunSandbox(options.experimental_sandbox).save(
          input,
          { toolCallId: options.toolCallId, artifactIndex: options.artifactIndex },
          options.abortSignal,
        ),
      { contextSchema: artifactToolContextSchema },
    ),
  );
  return {
    environment,
    activateAuthorizationMode: async (mode: AuthorizationMode) => {
      await orchestrator.activateAuthorizationMode(mode);
      const profile = permissionProfileForAuthorizationMode(mode, workspacePermissionProfile);
      environment.permissions = {
        profileId: permissionProfileIdForAuthorizationMode(mode),
        enforcement: permissionProfileSummary(profile),
        authorizationMode: mode,
      };
      return profile;
    },
    manifests,
    permissionProfile,
    processManager: orchestrator.services.processes,
    toolApproval: orchestrator.toolApproval,
    dispose: async () => orchestrator.close(),
  };
}
