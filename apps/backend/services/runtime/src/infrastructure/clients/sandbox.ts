import { propagationHeaders } from "@backend/platform-node/foundation";

import {
  RuntimeSandboxClient,
  type SandboxContinue,
  type SandboxProcess,
  type SandboxScope as TransportSandboxScope,
  type SandboxSession,
  type SandboxStart,
  type SandboxWorkspaceSnapshot,
} from "#runtime/transport";

import { getServerSettings } from "../../config/server.js";

export type SandboxScope = TransportSandboxScope;
export type SandboxAttemptScope = Pick<SandboxScope, "session_id" | "run_id" | "attempt_epoch">;

export class RuntimeSandboxAdapter {
  constructor(private readonly client: RuntimeSandboxClient) {}

  create(scope: SandboxScope): Promise<SandboxSession> {
    return this.client.create(scope);
  }

  start(
    id: string,
    input: Omit<SandboxStart, "scope"> & { scope: SandboxScope },
    signal?: AbortSignal,
  ): Promise<SandboxProcess> {
    return this.client.start(id, input, signal);
  }

  write(
    id: string,
    processId: string,
    input: Omit<SandboxContinue, "scope"> & { scope: SandboxScope },
    signal?: AbortSignal,
  ): Promise<SandboxProcess> {
    return this.client.write(id, processId, input, signal);
  }

  cancel(id: string, processId: string, scope: SandboxScope): Promise<SandboxProcess> {
    return this.client.cancel(id, processId, scope);
  }

  terminateAllProcesses(id: string, scope: SandboxScope) {
    return this.client.terminateAllProcesses(id, scope);
  }
  destroy(scope: SandboxScope): Promise<{ destroyed: boolean }> {
    return this.client.destroy(scope);
  }

  snapshot(id: string, scope: SandboxScope): Promise<SandboxWorkspaceSnapshot> {
    return this.client.snapshot(id, scope);
  }

  inventory(id: string, scope: SandboxScope): Promise<SandboxWorkspaceSnapshot> {
    return this.client.inventory(id, scope);
  }

  retain(id: string, scope: SandboxScope): Promise<{ retained: boolean }> {
    return this.client.retain(id, scope);
  }

  acquireWorkspaceEdit(id: string, scope: SandboxScope, token?: string): Promise<{ token: string }> {
    return this.client.acquireWorkspaceEdit(id, scope, token);
  }

  releaseWorkspaceEdit(id: string, scope: SandboxScope, token: string): Promise<{ released: boolean }> {
    return this.client.releaseWorkspaceEdit(id, scope, token);
  }

  upload(
    id: string,
    scope: SandboxScope,
    path: string,
    body: ReadableStream<Uint8Array>,
    signal?: AbortSignal,
    workspaceEditToken?: string,
    conditions?: { mode?: "create" | "overwrite"; expectedSha256?: string },
  ): Promise<void> {
    return this.client.upload(id, scope, path, body, signal, workspaceEditToken, conditions);
  }

  download(
    id: string,
    scope: SandboxScope,
    path: string,
    signal?: AbortSignal,
    workspaceEditToken?: string,
  ): Promise<ReadableStream<Uint8Array>> {
    return this.client.download(id, scope, path, signal, workspaceEditToken);
  }

  deleteFile(
    id: string,
    scope: SandboxScope,
    path: string,
    expectedSha256: string,
    signal?: AbortSignal,
  ): Promise<void> {
    return this.client.deleteFile(id, scope, path, expectedSha256, signal);
  }
}

export function sandboxClient(): RuntimeSandboxAdapter {
  const settings = getServerSettings();
  return new RuntimeSandboxAdapter(
    new RuntimeSandboxClient({
      baseUrl: settings.sandboxRoleUrl,
      internalToken: settings.internalApiToken,
      callerService: "runtime",
      propagatedHeaders: propagationHeaders,
    }),
  );
}
