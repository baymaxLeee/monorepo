import { join } from "node:path";

import type { LocalEvent } from "../contracts/bridge.generated";
import type { LocalAuth } from "./auth";
import { RuntimeHost } from "./host-runtime";
import { scopedSessionDirectory } from "./runtime-home";

export interface PartitionClient {
  auth?: Pick<LocalAuth, "identity" | "valid" | "fetch">;
  readonly sessions: Set<string>;
  readonly delegated: Set<string>;
  readonly drafts: Set<string>;
  notify: (event: LocalEvent) => void;
}
type Partition = {
  directory: string;
  runtime: RuntimeHost;
  ready: Promise<void>;
  publish(event: LocalEvent, except?: PartitionClient): void;
};

function createPartition(directory: string, principalId: string, runtime: string, controls: string[]) {
  const clients = new Set<PartitionClient>();
  let cleanupAuth: PartitionClient["auth"];
  function publish(event: LocalEvent, except?: PartitionClient) {
    for (const client of clients) {
      if (event.type === "session-removed") client.sessions.delete(event.sessionId);
      if (client === except || !client.auth?.valid()) continue;
      if (event.type === "stream" || event.type === "desktop-permission-required") {
        if (!client.sessions.has(event.sessionId)) continue;
        if (event.type === "stream" && event.chunk === null) client.sessions.delete(event.sessionId);
      }
      if (event.type === "delegated-task-stream") {
        if (!client.delegated.has(event.subscriptionId)) continue;
        if (!event.frame) client.delegated.delete(event.subscriptionId);
      }
      client.notify(event);
    }
  }
  const host = new RuntimeHost(
    runtime,
    async (path, init) => {
      if (cleanupAuth && path === "/api/tools-server/generations/cancel") return cleanupAuth.fetch(path, init);
      for (const client of clients) if (client.auth?.valid()) return client.auth.fetch(path, init);
      throw new Error("请先登录并选择工作区");
    },
    publish,
  );
  const ready = host.open({
    directory,
    principalId,
    controlDirectories: controls,
    supervisor: join(runtime, "supervisor"),
    executable: join(runtime, "node"),
    fileWorker: join(runtime, "file-worker.cjs"),
  });
  return {
    directory,
    clients,
    runtime: host,
    ready,
    publish,
    async close(auth: PartitionClient["auth"]) {
      cleanupAuth = auth;
      try {
        await host.close();
      } finally {
        cleanupAuth = undefined;
      }
    },
  };
}

type Entry = ReturnType<typeof createPartition>;
export class PartitionRegistry {
  private readonly partitions = new Map<string, Entry>();
  private readonly closing = new Map<string, Promise<void>>();
  private readonly attached = new Map<PartitionClient, Entry>();

  constructor(
    private readonly root: string,
    private readonly runtime: string,
    private readonly controls: string[],
  ) {}

  get(client: PartitionClient): Partition | undefined {
    return this.attached.get(client);
  }

  async attach(client: PartitionClient, scope: string, signal: AbortSignal) {
    const directory = scopedSessionDirectory(this.root, scope);
    // A second generation can already be closing when this waiter resumes.
    while (this.closing.has(directory)) await this.closing.get(directory);
    if (signal.aborted || !client.auth?.valid() || client.auth.identity() !== scope)
      throw new Error("本地连接已关闭或已过期");
    if (this.attached.has(client)) throw new Error("无效的本地握手");
    const entry = this.partitions.get(directory) ?? createPartition(directory, scope, this.runtime, this.controls);
    this.partitions.set(directory, entry);
    this.attached.set(client, entry);
    entry.clients.add(client);
    try {
      await entry.ready;
      if (signal.aborted || !client.auth?.valid() || this.get(client) !== entry)
        throw new Error("本地连接已关闭或已过期");
    } catch (error) {
      await this.detach(client).catch(() => {});
      throw error;
    }
  }

  async detach(client: PartitionClient) {
    const entry = this.attached.get(client);
    if (!entry) return;
    this.attached.delete(client);
    entry.clients.delete(client);
    if (entry.clients.size) {
      for (const id of client.drafts) void entry.runtime.call({ method: "discardEmpty", payload: id }).catch(() => {});
      for (const id of client.delegated)
        void entry.runtime.call({ method: "closeDelegatedTaskStream", payload: id }).catch(() => {});
      return;
    }
    this.partitions.delete(entry.directory);
    const shutdown = entry.close(client.auth).finally(() => this.closing.delete(entry.directory));
    // Report cleanup failures to the departing client. Reconnects only wait for retirement.
    this.closing.set(
      entry.directory,
      shutdown.catch(() => {}),
    );
    await shutdown;
  }
}
