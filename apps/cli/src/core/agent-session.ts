import { randomUUID } from "node:crypto";

import type {
  LocalPendingInput,
  LocalInteractionResponseCommand,
  LocalSessionSnapshot,
  LocalStream,
} from "@repo/runtime-local/bridge";
import type { LocalClient } from "@repo/runtime-local/client";

import { prepareDraft, type DraftPart } from "../cli/file-processor.ts";
import type { SessionDestination } from "./session-manager.ts";
import type { SessionStream } from "./session-stream.ts";
import type { Setting } from "./settings.ts";

export class AgentSession {
  constructor(
    private readonly connection: () => Promise<LocalClient>,
    public id: string | undefined,
    readonly output: SessionStream,
  ) {}
  prepare({
    workspace,
    providerId,
    reasoningEffort,
  }: Pick<LocalSessionSnapshot, "workspace" | "providerId" | "reasoningEffort">) {
    this.output.state({
      model: providerId,
      workspace,
      providerId,
      reasoningEffort,
      mode: "local",
      title: "",
      authorizationMode: "ask-for-approval",
      status: "idle",
      turnId: null,
      pendingInputs: [],
      contextUsage: null,
      error: null,
      pluginActivations: [],
    });
  }
  async attach() {
    this.output.attach(await (await this.connection()).call<LocalStream>("openStream", this.id));
    this.output.present();
  }
  async getSnapshot() {
    if (!this.id) throw new Error("No session history yet.");
    return (await this.connection()).call<LocalSessionSnapshot>("get", { id: this.id });
  }
  async navigate(destination: Exclude<SessionDestination, { type: "new" }>) {
    const { id } = this;
    const client = await this.connection();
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
    }
  }
  async refresh() {
    if (!this.id) return;
    // The stream is still attached after a rejected command. Its queued chunks own the transcript.
    this.output.refresh(await this.getSnapshot());
  }
  async send(draft: DraftPart[], target: string | null, mode: LocalPendingInput["mode"] = "follow-up") {
    if (!target && mode === "next-turn") throw new Error("The turn has ended. Send the message again.");
    const { output } = this;
    const materialize = await prepareDraft(draft);
    const client = await this.connection();
    const fresh = !this.id;
    if (fresh) {
      const { workspace, providerId, reasoningEffort, authorizationMode, pluginActivations } = output.snapshot!;
      await client.call("grantWorkspace", workspace);
      const created = await client.call<LocalSessionSnapshot>("create", {
        workspace,
        providerId,
        reasoningEffort,
        authorizationMode,
        pluginActivations,
      });
      this.id = created.id;
    }
    const id = this.id!;
    try {
      const parts = await materialize(client, id);
      const messageId = randomUUID();
      if (target) {
        await client.call("submitRunInput", { id, expectedTurnId: target, messageId, parts, mode });
        output.mode.onAccepted?.();
      } else {
        const segment = await client.call<string | null>("send", { id, messageId, parts });
        if (!segment) throw new Error("The message could not start a turn. Reopen the session.");
        if (fresh) {
          output.mode.session?.(id);
          if (output.snapshot) output.snapshot.id = id;
        }
        output.start(segment);
        output.mode.onUser?.(parts);
      }
    } catch (error) {
      if (fresh) {
        if (await client.call<boolean>("discardEmpty", id)) this.id = undefined;
        else await this.attach();
      }
      throw error;
    }
  }
  async respond(command: LocalInteractionResponseCommand) {
    return (await this.connection()).call("submitInteractionResponse", { id: this.id, command });
  }
  async stop(expectedTurnId: string) {
    return (await this.connection()).call("stop", { id: this.id, expectedTurnId });
  }
  async configure(setting: Setting) {
    if (!this.id) {
      const change =
        setting.type === "policy"
          ? { authorizationMode: setting.authorizationMode }
          : { providerId: setting.providerId, reasoningEffort: setting.reasoningEffort };
      return this.output.state({ ...this.output.snapshot!, ...change });
    }
    if (setting.type === "policy")
      return (await this.connection()).call("setAuthorizationMode", {
        id: this.id,
        authorizationMode: setting.authorizationMode,
      });
    const { providerId, reasoningEffort } = setting;
    return (await this.connection()).call("setModelBinding", { id: this.id, providerId, reasoningEffort });
  }
}
