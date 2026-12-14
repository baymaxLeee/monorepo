import { randomUUID } from "node:crypto";

import type {
  LocalPendingInput,
  LocalInteractionResponseCommand,
  LocalSessionSnapshot,
  LocalStream,
} from "@repo/runtime-local/bridge";
import type { LocalClient } from "@repo/runtime-local/client";

import { materialize, type DraftPart } from "../cli/file-processor.ts";
import type { SessionDestination } from "./session-manager.ts";
import type { SessionStream } from "./session-stream.ts";
import type { Setting } from "./settings.ts";

export class AgentSession {
  constructor(
    private readonly client: LocalClient,
    private readonly id: string,
    readonly output: SessionStream,
  ) {}
  async attach() {
    this.output.attach(await this.client.call<LocalStream>("openStream", this.id));
    this.output.present();
  }
  getSnapshot() {
    return this.client.call<LocalSessionSnapshot>("get", { id: this.id });
  }
  async navigate(destination: SessionDestination) {
    const { client, id } = this;
    switch (destination.type) {
      case "resume":
        return destination.id;
      case "select": {
        const { expectedLeaf, target } = destination;
        await client.call("changeHistory", { id, expectedLeaf, action: { type: "select", target } });
        await this.attach();
        return id;
      }
      case "fork":
        return client.call<string>("forkSession", { id, target: destination.target });
      case "new": {
        const { workspace, providerId, reasoningEffort } = this.output.snapshot!;
        const created = await client.call<LocalSessionSnapshot>("create", {
          workspace,
          providerId,
          reasoningEffort,
          authorizationMode: "ask-for-approval",
          pluginActivations: [],
        });
        return created.id;
      }
    }
  }
  async refresh() {
    // The stream is still attached after a rejected command. Its queued chunks own the transcript.
    this.output.refresh(await this.getSnapshot());
  }
  async send(draft: DraftPart[], target: string | null, mode: LocalPendingInput["mode"] = "follow-up") {
    if (!target && mode === "next-turn") throw new Error("当前轮次已经结束，请重新发送");
    const { id, client, output } = this;
    const parts = await materialize(client, id, draft);
    const messageId = randomUUID();
    if (target) {
      await client.call("submitRunInput", { id, expectedTurnId: target, messageId, parts, mode });
      output.mode.onAccepted?.();
    } else {
      const segment = await client.call<string | null>("send", { id, messageId, parts });
      if (!segment) throw new Error("消息未取得执行权，请重新打开会话");
      output.start(segment);
      output.mode.onUser?.(parts);
    }
  }
  respond(command: LocalInteractionResponseCommand) {
    return this.client.call("submitInteractionResponse", { id: this.id, command });
  }
  stop(expectedTurnId: string) {
    return this.client.call("stop", { id: this.id, expectedTurnId });
  }
  configure(setting: Setting) {
    if (setting.type === "policy")
      return this.client.call("setAuthorizationMode", { id: this.id, authorizationMode: setting.authorizationMode });
    const { providerId, reasoningEffort } = setting;
    return this.client.call("setModelBinding", { id: this.id, providerId, reasoningEffort });
  }
}
