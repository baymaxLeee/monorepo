import type { RuntimeInputOutcome, RuntimeTurnInputStore } from "@repo/agent-runtime";

import type { LocalThread } from "../../contracts/bridge.generated";

/** SQLite metadata owns accepted inputs across invocations. The in-memory claim
 * set only prevents handing one id to the same SDK invocation twice. */
export class LocalTurnInputs implements RuntimeTurnInputStore {
  private readonly claimed = new Set<string>();
  private handoff?: Promise<void>;
  private release?: () => void;

  constructor(
    private readonly thread: LocalThread,
    private readonly save: () => void,
  ) {}

  get boundary() {
    return this.handoff;
  }

  take(boundary: "start" | "step-end") {
    if (boundary === "step-end")
      this.handoff = new Promise<void>((resolve) => {
        this.release = resolve;
      });
    const inputs = this.thread.pendingInputs.filter(
      (input) => input.turnId === this.thread.turnId && input.state === "accepted" && !this.claimed.has(input.id),
    );
    for (const input of inputs) {
      this.claimed.add(input.id);
      // A prior invocation's non-delivery receipt no longer covers this claim.
      if (input.reason) {
        input.reason = undefined;
        this.save();
      }
    }
    return inputs.map((input) => ({
      id: input.id,
      mode: input.mode,
      parts: input.parts ?? [{ type: "text" as const, text: input.text }],
    }));
  }

  open() {
    this.release?.();
    this.release = undefined;
    this.handoff = undefined;
  }

  settle(receipt: RuntimeInputOutcome) {
    const input = this.thread.pendingInputs.find((input) => input.id === receipt.id);
    if (!input) throw new Error("本地补充输入缺少入队记录");
    if (receipt.type === "delivered") {
      input.state = "delivered";
      input.stepNumber = receipt.stepNumber;
      input.reason = undefined;
    } else {
      input.reason = receipt.reason;
    }
    this.save();
  }
}
