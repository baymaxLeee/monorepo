import {
  createToolManifests,
  createUploadArtifactsTool,
  type ExecutionEnvironment,
  clonePermissionProfile,
  compilePermissionProfile,
  permissionProfileForAuthorizationMode,
  permissionProfileIdForAuthorizationMode,
  permissionProfileSummary,
  type AuthorizationMode,
  type PermissionProfile,
} from "@repo/runtime-core";

import { artifactToolContextSchema } from "../../../application/agent/tools/context.js";
import { requireRunSandbox } from "./cloud-sandbox.js";

export const CLOUD_EXECUTION_ENVIRONMENT = {
  id: "cloud",
  workspace: {
    root: "/workspace",
    access: "read-write",
    isolation: "ephemeral",
    persistence: "session",
    externalSources: "read-only",
  },
  network: { access: "restricted", protocols: ["http", "https"] },
  process: { shell: true, lifetime: "turn", backgroundServices: "turn-scoped" },
  guidance: {
    delivery:
      "Use upload_artifacts for deliverables you link in this reply, including requested unchanged files from earlier turns. Skip unchanged files already published in this turn. Only link successful results, e.g. [Report](/workspace/work/final%20report.md).",
  },
  permissions: { profileId: ":workspace", enforcement: "managed", authorizationMode: "ask-for-approval" },
} as const satisfies ExecutionEnvironment;

function cloudWorkspacePermissionProfile(): PermissionProfile {
  const profile = compilePermissionProfile(":workspace", { workspaceRoots: ["/workspace", "/workspace/work"] }).profile;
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

export async function createCloudToolAdapters(authorizationMode: AuthorizationMode = "ask-for-approval") {
  const workspacePermissionProfile = cloudWorkspacePermissionProfile();
  const permissionProfile = permissionProfileForAuthorizationMode(authorizationMode, workspacePermissionProfile);
  function executionEnvironment(mode: AuthorizationMode): ExecutionEnvironment {
    return {
      ...CLOUD_EXECUTION_ENVIRONMENT,
      permissions: {
        profileId: permissionProfileIdForAuthorizationMode(mode),
        enforcement: permissionProfileSummary(permissionProfileForAuthorizationMode(mode, workspacePermissionProfile)),
        authorizationMode: mode,
      },
    };
  }
  const environment = executionEnvironment(authorizationMode);
  const runtimeSettings = {
    authorizationMode,
    workspacePermissionProfile,
    fileSystemPolicy: {
      workspaceRoot: "/workspace",
      workingDirectory: "/workspace/work",
      immutableWriteRoots: ["/workspace/sources", "/workspace/.home"],
    },
  };
  function manifests(shellClis: readonly string[] = []) {
    const manifests = createToolManifests(
      {
        environment,
        run: async (input, attempt, options, io) => {
          options.abortSignal?.throwIfAborted();
          return requireRunSandbox(options.experimental_sandbox).runAttempt(attempt, {
            command: input.command,
            ...(shellClis.length ? { env: { COMER_PLUGIN_CLIS: shellClis.join(":") } } : {}),
            shell: input.shell,
            login: input.login,
            io,
            workingDirectory: input.workdir ?? "/workspace/work",
            abortSignal: options.abortSignal,
          });
        },
        files: {
          readText: (input, authority, options) =>
            requireRunSandbox(options.experimental_sandbox).readTextSnapshot({
              path: input.path,
              permissionProfile: authority.permissionProfile,
              abortSignal: options.abortSignal
                ? AbortSignal.any([options.abortSignal, authority.abortSignal])
                : authority.abortSignal,
            }),
          writeText: (input, authority, options) =>
            requireRunSandbox(options.experimental_sandbox).writeTextFileConditional({
              ...input,
              permissionProfile: authority.permissionProfile,
              abortSignal: options.abortSignal
                ? AbortSignal.any([options.abortSignal, authority.abortSignal])
                : authority.abortSignal,
            }),
          deleteFile: (input, authority, options) =>
            requireRunSandbox(options.experimental_sandbox).deleteTextFile({
              ...input,
              permissionProfile: authority.permissionProfile,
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
    return manifests;
  }
  return {
    environment,
    executionEnvironment,
    activateAuthorizationMode: async (mode: AuthorizationMode) => {
      const profile = permissionProfileForAuthorizationMode(mode, workspacePermissionProfile);
      environment.permissions = executionEnvironment(mode).permissions;
      return profile;
    },
    manifests,
    runtimeSettings,
    permissionProfile,
  };
}
