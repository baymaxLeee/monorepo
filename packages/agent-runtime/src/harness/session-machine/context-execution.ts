import type { RuntimeTokenUsage } from "../../context/usage.js";
import { runtimeTokenUsage } from "../../context/usage.js";
import type { RuntimeTurnAttemptSession, StoredRuntimeSession } from "../../execution/session/session.js";
import type { RuntimeTurnAttemptOwnership } from "../../hosts/fenced/storage.js";
import { canonicalDigest } from "../../protocol/canonical.js";
import type { Usage } from "../../protocol/session-events/envelope.js";
import type { ApprovalReviewRequest } from "../../tools/guardian/reviewer.js";
import { errorInfo, modelRunSettledFacts } from "../facts.js";
import { fact, transition } from "./commit.js";
import { failChange, settleContextModelRun, startChange, startContextModelRun } from "./context-changes.js";

function usage(value: RuntimeTokenUsage): Usage {
  return {
    inputTokens: value.inputTokens ?? 0,
    outputTokens: value.outputTokens ?? 0,
    cacheReadTokens: value.cachedInputTokens ?? 0,
    cacheWriteTokens: 0,
  };
}

/** Shared owner for every provider call used to build a context checkpoint. */
export class RuntimeContextChangeExecution {
  constructor(
    private readonly session: RuntimeTurnAttemptSession,
    readonly changeId: string,
    private readonly turnId: string,
    private readonly options: {
      readonly kind: "compaction" | "policy-review";
      readonly triggerInputTokens?: () => number;
    },
  ) {}

  async runModel<T extends { readonly usage: RuntimeTokenUsage }>(input: {
    readonly modelId: string;
    readonly settingsRevision: number;
    claim(modelRunId: string): Promise<void>;
    invoke(): Promise<T>;
  }): Promise<T> {
    const modelRunId = await this.allocateModelRunId();
    await this.session.transition({ at: new Date().toISOString(), commitId: `${modelRunId}:started` }, (view) => {
      if (view.modelRuns[modelRunId] !== undefined) {
        throw new Error(`Context ModelRun identity ${modelRunId} already exists`);
      }
      const context = view.contextChanges[this.changeId];
      if (context?.status === "settled") throw new Error(`ContextChange ${this.changeId} is already settled`);
      const interrupted = Object.values(view.modelRuns).filter(
        (run) => run.status !== "settled" && "changeId" in run.owner && run.owner.changeId === this.changeId,
      );
      return transition([
        ...(context === undefined
          ? startChange({
              changeId: this.changeId,
              kind: this.options.kind,
              turnId: this.turnId,
              ...(this.options.triggerInputTokens
                ? { trigger: { inputTokens: this.options.triggerInputTokens() } }
                : {}),
            })
          : []),
        ...interrupted.flatMap(({ modelRunId: interruptedId }) =>
          modelRunSettledFacts({
            modelRunId: interruptedId,
            outcome: "interrupted",
            error: {
              code: "CONTEXT_MODEL_RUN_INTERRUPTED",
              message: "The previous context-change provider attempt did not settle.",
            },
          }),
        ),
        ...startContextModelRun({
          changeId: this.changeId,
          modelRunId,
          modelId: input.modelId,
          settingsRevision: input.settingsRevision,
        }),
      ]);
    });
    try {
      await input.claim(modelRunId);
      const result = await input.invoke();
      await this.session.transition({ at: new Date().toISOString(), commitId: `${modelRunId}:completed` }, (view) =>
        view.modelRuns[modelRunId]?.status === "settled"
          ? { replayOf: modelRunId }
          : transition([
              ...settleContextModelRun({ modelRunId, usage: usage(result.usage) }),
              ...(this.options.kind === "policy-review"
                ? [
                    fact("context.settled", {
                      changeId: this.changeId,
                      kind: "policy-review",
                      outcome: "completed",
                    }),
                  ]
                : []),
            ]),
      );
      return result;
    } catch (error) {
      if (this.options.kind === "compaction") {
        await this.session.transition({ at: new Date().toISOString(), commitId: `${modelRunId}:failed` }, (view) =>
          view.modelRuns[modelRunId]?.status === "settled"
            ? { replayOf: modelRunId }
            : transition(modelRunSettledFacts({ modelRunId, outcome: "failed", error: errorInfo(error) })),
        );
      } else await this.fail(error);
      throw error;
    }
  }

  async fail(error: unknown) {
    if ((await this.session.load()).view.contextChanges[this.changeId]?.status !== "running") return;
    await this.session.transition({ at: new Date().toISOString(), commitId: `${this.changeId}:failed` }, (view) =>
      view.contextChanges[this.changeId]?.status === "settled"
        ? { replayOf: this.changeId }
        : transition(failChange(view, { changeId: this.changeId, error })),
    );
  }

  private async allocateModelRunId(): Promise<string> {
    const { view } = await this.session.load();
    const count = Object.values(view.modelRuns).filter(
      (run) => "changeId" in run.owner && run.owner.changeId === this.changeId,
    ).length;
    return `${this.changeId}:model:${count}`;
  }
}

/** The single durable admission path for an approval-review provider call. */
export async function runTrackedPolicyReview<T extends { readonly usage: unknown }>(
  session: StoredRuntimeSession,
  owner: RuntimeTurnAttemptOwnership,
  input: {
    readonly request: ApprovalReviewRequest;
    readonly modelId: string;
    readonly settingsRevision: number;
    claim(modelRunId: string): Promise<void>;
    invoke(): Promise<T>;
  },
): Promise<T> {
  const changeId = `policy-review_${canonicalDigest({
    action: input.request.action,
    callId: input.request.toolCallId,
    category: input.request.category,
    policyRevision: input.request.action.policyRevision,
    reason: input.request.reason,
    turnId: owner.turnId,
  })}`;
  const context = new RuntimeContextChangeExecution(
    session.forTurnAttempt(owner.turnId, owner.attemptEpoch),
    changeId,
    owner.turnId,
    { kind: "policy-review" },
  );
  const tracked = await context.runModel({
    modelId: input.modelId,
    settingsRevision: input.settingsRevision,
    claim: (modelRunId) => input.claim(modelRunId),
    invoke: async () => {
      const value = await input.invoke();
      return { usage: runtimeTokenUsage(value.usage), value };
    },
  });
  return tracked.value;
}
