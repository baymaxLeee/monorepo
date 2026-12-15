import { createHash } from "node:crypto";

import { createToolManifests, type ExecutionEnvironment, type compilePermissionProfile } from "@repo/runtime-core";

import type { LocalSessionSnapshot } from "../../contracts/bridge.generated";
import type { LocalWorkspaces } from "./workspace";

export function localExecutionEnvironment(
  sessionSnapshot: Pick<LocalSessionSnapshot, "workspace" | "authorizationMode">,
  activePermission: ReturnType<typeof compilePermissionProfile>,
) {
  return {
    id: `local:${createHash("sha256").update(sessionSnapshot.workspace).digest("hex").slice(0, 32)}`,
    location: "local",
    workspace: {
      root: sessionSnapshot.workspace,
      access: "read-write",
      isolation: "direct",
      persistence: "host",
      externalSources: "unavailable",
    },
    network: {
      access:
        activePermission.profile.type === "disabled"
          ? "public"
          : activePermission.profile.network.type === "public"
            ? "public"
            : "restricted",
      protocols: ["http", "https"],
    },
    process: { shell: true, lifetime: "turn", backgroundServices: "turn-scoped" },
    deliverables: "workspace-reference",
    permissions: {
      profileId: activePermission.id,
      enforcement: activePermission.profile.type,
      authorizationMode: sessionSnapshot.authorizationMode,
    },
  } as const satisfies ExecutionEnvironment;
}

export function localExecutionTools(
  sessionSnapshot: Pick<LocalSessionSnapshot, "workspace" | "authorizationMode">,
  workspaces: LocalWorkspaces,
  activePermission: ReturnType<typeof compilePermissionProfile>,
  attachmentRoot: string,
) {
  const environment = localExecutionEnvironment(sessionSnapshot, activePermission);
  const executionManifests = createToolManifests({
    environment,
    files: {
      readText: async ({ path }, authority, options) => {
        const signal = options.abortSignal
          ? AbortSignal.any([options.abortSignal, authority.abortSignal])
          : authority.abortSignal;
        const result = await workspaces.access(sessionSnapshot.workspace, (current) =>
          current.sandbox.file(
            authority.permissionProfile,
            { operation: "readOptional", path },
            signal,
            attachmentRoot,
            "/",
          ),
        );
        if (result === null) return null;
        if (
          !result ||
          typeof result !== "object" ||
          !("content" in result) ||
          typeof result.content !== "string" ||
          !("hash" in result) ||
          typeof result.hash !== "string" ||
          !/^[a-f0-9]{64}$/u.test(result.hash)
        ) {
          throw new Error("文件 helper 返回了无效读取结果");
        }
        return { content: result.content, sha256: result.hash, bytes: Buffer.byteLength(result.content) };
      },
      writeText: async ({ path, content, mode, expectedSha256 }, authority, options) => {
        const signal = options.abortSignal
          ? AbortSignal.any([options.abortSignal, authority.abortSignal])
          : authority.abortSignal;
        const result = await workspaces.access(sessionSnapshot.workspace, async (current) => {
          const written = await current.sandbox.file(
            authority.permissionProfile,
            {
              operation: "write",
              path,
              content,
              expectedHash: mode === "create" ? null : expectedSha256,
            },
            signal,
            undefined,
            "/",
          );
          await new Promise<void>((resolve) => {
            setImmediate(resolve);
          });
          current.flushChanges();
          return written;
        });
        if (
          !result ||
          typeof result !== "object" ||
          !("hash" in result) ||
          typeof result.hash !== "string" ||
          !/^[a-f0-9]{64}$/u.test(result.hash)
        ) {
          throw new Error("文件 helper 返回了无效写入结果");
        }
        return {
          path,
          sha256: result.hash,
          bytes: Buffer.byteLength(content),
          created: mode === "create",
        };
      },
      deleteFile: async ({ path, expectedSha256 }, authority, options) => {
        const signal = options.abortSignal
          ? AbortSignal.any([options.abortSignal, authority.abortSignal])
          : authority.abortSignal;
        await workspaces.access(sessionSnapshot.workspace, async (current) => {
          await current.sandbox.file(
            authority.permissionProfile,
            { operation: "delete", path, expectedHash: expectedSha256 },
            signal,
            undefined,
            "/",
          );
          await new Promise<void>((resolve) => {
            setImmediate(resolve);
          });
          current.flushChanges();
        });
      },
    },
    run: async (input, attempt, options, io) => {
      options.abortSignal?.throwIfAborted();
      const { w, running } = await workspaces.access(sessionSnapshot.workspace, async (w) => {
        await w.sandbox.prepareShell(
          AbortSignal.any([attempt.abortSignal, io.signal, ...(options.abortSignal ? [options.abortSignal] : [])]),
        );
        const running = w.sandbox.execute(
          { ...attempt, attachmentRoot },
          input.shell ?? w.sandbox.shell,
          [input.login ? "-lc" : "-c", input.command],
          undefined,
          io.signal,
          undefined,
          io,
          input.workdir,
        );
        return { w, running };
      });
      const result = await running;
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      w.flushChanges();
      return result;
    },
  });
  return { environment, executionManifests };
}
