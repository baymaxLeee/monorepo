import type { LanguageModelUsage } from "ai";

import type { RuntimeTurnAttemptSession, StoredRuntimeSession } from "../../execution/session/session.js";
import type { RuntimeTurnAttemptOwnership } from "../../hosts/fenced/storage.js";
import { canonicalDigest } from "../../protocol/canonical.js";
import type { ApprovalReviewRequest } from "../../tools/guardian/reviewer.js";
import { errorInfo, modelRunSettledFacts, usageOf } from "../facts.js";
import { fact, transition } from "./commit.js";
import { failChange, settleContextModelRun, startChange, startContextModelRun } from "./context-changes.js";

/** Shared owner for provider calls during compaction and policy review. */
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

  async runModel<T extends { readonly usage: LanguageModelUsage }>(input: {
    readonly modelId: string;
    readonly settingsRevision: number;
    claim(modelRunId: string): Promise<void>;
    invoke(advance: (usage: LanguageModelUsage) => Promise<void>): Promise<T>;
  }): Promise<T> {
    let modelRunId = await this.allocateModelRunId();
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
      const result = await input.invoke(async (usage) => {
        if (this.options.kind !== "policy-review")
          throw new Error("Only policy reviews may request an investigation step");
        const previous = modelRunId;
        const next = await this.allocateModelRunId();
        await this.session.transition({ at: new Date().toISOString(), commitId: `${next}:started` }, (view) => {
          if (
            view.contextChanges[this.changeId]?.status !== "running" ||
            view.modelRuns[previous]?.status !== "running" ||
            view.modelRuns[next]
          )
            throw new Error("Review no longer owns its current model step");
          return transition([
            ...settleContextModelRun({ modelRunId: previous, usage: usageOf(usage), finishReason: "tool-calls" }),
            ...startContextModelRun({
              changeId: this.changeId,
              modelRunId: next,
              modelId: input.modelId,
              settingsRevision: input.settingsRevision,
            }),
          ]);
        });
        modelRunId = next;
        await input.claim(modelRunId);
      });
      await this.session.transition({ at: new Date().toISOString(), commitId: `${modelRunId}:completed` }, (view) =>
        view.modelRuns[modelRunId]?.status === "settled"
          ? { replayOf: modelRunId }
          : transition([
              ...settleContextModelRun({ modelRunId, usage: usageOf(result.usage) }),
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
      } else await this.fail(new Error("Automatic policy review failed"));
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

export function policyReviewId(turnId: string, request: ApprovalReviewRequest) {
  return `policy-review_${canonicalDigest({
    action: request.action,
    callId: request.toolCallId,
    category: request.category,
    policyRevision: request.action.policyRevision,
    reason: request.reason,
    turnId,
  })}`;
}

/** The single durable admission path for an approval-review provider call. */
export async function runTrackedPolicyReview<T extends { readonly usage: LanguageModelUsage }>(
  session: StoredRuntimeSession,
  owner: RuntimeTurnAttemptOwnership,
  input: {
    readonly request: ApprovalReviewRequest;
    readonly modelId: string;
    readonly settingsRevision: number;
    claim(modelRunId: string): Promise<void>;
    invoke(advance: (usage: LanguageModelUsage) => Promise<void>): Promise<T>;
  },
): Promise<T> {
  const changeId = policyReviewId(owner.turnId, input.request);
  const context = new RuntimeContextChangeExecution(
    session.forTurnAttempt(owner.turnId, owner.attemptEpoch),
    changeId,
    owner.turnId,
    { kind: "policy-review" },
  );
  return context.runModel(input);
}
