import { randomUUID } from "node:crypto";

import type {
  LocalInteractionResponseCommand,
  LocalSessionSnapshot,
  LocalStream,
} from "@repo/local-agent-runtime/bridge";
import type { LocalClient } from "@repo/local-agent-runtime/client";

import { draftParts, materialize, type DraftPart } from "./composer";
import { messageText, type Output } from "./output";
import { cycleSetting, type Cycle, settings, type providers, type Setting } from "./settings";
import type { Terminal } from "./terminal";

export type Action =
  | { type: "cycle"; action: Cycle }
  | Setting
  | { type: "respond"; command: LocalInteractionResponseCommand }
  | { type: "input"; line: string; target: string | null };

export class Session {
  constructor(
    private readonly client: LocalClient,
    private readonly id: string,
    readonly output: Output,
    private readonly ui: Terminal | undefined,
    private readonly load: () => ReturnType<typeof providers>,
    private readonly enqueue: (action: Action) => void,
  ) {}
  async attach() {
    this.output.attach(await this.client.call<LocalStream>("openStream", this.id));
    this.output.present();
  }
  async refresh() {
    // The stream is still attached after a rejected command. Its queued chunks own the transcript.
    this.output.refresh(await this.client.call<LocalSessionSnapshot>("get", { id: this.id }));
  }
  async send(draft: DraftPart[], target: string | null) {
    const { id, client, output } = this;
    const parts = await materialize(client, id, draft);
    const messageId = randomUUID();
    if (target) {
      await client.call("submitRunInput", { id, expectedTurnId: target, messageId, parts, mode: "follow-up" });
      // In the interactive view pendingInputs owns the preview. Only delivery enters the transcript.
      if (!this.ui) output.notice("追加指令已接纳，等待投递");
    } else {
      const segment = await client.call<string | null>("send", { id, messageId, parts });
      if (!segment) throw new Error("消息未取得执行权，请重新打开会话");
      output.start(segment);
      this.ui?.transcript.user(messageText(parts));
    }
  }
  async handle(action: Action) {
    const { id, client, ui, output, enqueue } = this;
    switch (action.type) {
      case "respond":
        return client.call("submitInteractionResponse", { id, command: action.command });
      case "cycle":
      case "model": {
        if (action.type === "cycle" && (!output.snapshot || !ui)) return;
        const { providerId, reasoningEffort } =
          action.type === "model" ? action : await cycleSetting(action.action, output.snapshot!, this.load, ui!);
        return client.call("setModelBinding", { id, providerId, reasoningEffort });
      }
      case "policy":
        return client.call("setAuthorizationMode", { id, authorizationMode: action.authorizationMode });
    }
    const { target } = action;
    let text = action.line.trim();
    if (!text || ui?.command(text)) return;
    if (text === "/stop") {
      if (!target) throw new Error("没有可停止的轮次");
      return client.call("stop", { id, expectedTurnId: target });
    }
    if (text === "/respond") return output.present(true);
    if (text.startsWith("/choose ") || text.startsWith("/answer "))
      return client.call("submitInteractionResponse", { id, command: output.response(text) });
    if (/^\/(?:model|effort|permissions)(?:\s|$)/.test(text))
      return settings(text, output.snapshot!, ui, this.load, enqueue);
    if (text === "/steer" || text.startsWith("/steer ")) {
      if (!target) throw new Error("当前没有可追加指令的轮次");
      text = text.slice(6).trim();
      if (!text && ui)
        return ui.ask("输入追加指令", (line) => enqueue({ type: "input", line: "/steer " + line, target }));
      if (!text) throw new Error("请输入追加指令");
    } else if (text.startsWith("/")) throw new Error("未知命令，输入 / 查看可用命令");
    return this.send(draftParts(text), target);
  }
}
