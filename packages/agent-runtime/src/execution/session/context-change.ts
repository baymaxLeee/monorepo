import type { RuntimeTokenUsage } from "../../context/usage.js";
import { modelRunSettledFacts } from "../../harness/facts.js";
import { fact, transition } from "../../harness/session-machine/commit.js";
import {
  failChange,
  settleContextModelRun,
  startChange,
  startContextModelRun,
} from "../../harness/session-machine/context-changes.js";
import type { Usage } from "../../protocol/session-events/envelope.js";
import type { RuntimeTurnAttemptSession } from "../runtime-session.js";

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
  #nextOrdinal: number | undefined;

  constructor(
    private readonly session: RuntimeTurnAttemptSession,
    readonly changeId: string,
    private readonly turnId: string,
    private readonly options: {
      readonly kind: string;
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
    await input.claim(modelRunId);
    try {
      const result = await input.invoke();
      await this.session.transition({ at: new Date().toISOString(), commitId: `${modelRunId}:completed` }, (view) =>
        view.modelRuns[modelRunId]?.status === "settled"
          ? { replayOf: modelRunId }
          : transition(settleContextModelRun({ modelRunId, usage: usage(result.usage) })),
      );
      return result;
    } catch (error) {
      await this.session
        .transition({ at: new Date().toISOString(), commitId: `${this.changeId}:failed` }, (view) =>
          transition(failChange(view, { changeId: this.changeId, error })),
        )
        .catch(() => undefined);
      throw error;
    }
  }

  async complete(): Promise<void> {
    await this.session.transition({ at: new Date().toISOString(), commitId: `${this.changeId}:completed` }, (view) => {
      const context = view.contextChanges[this.changeId];
      if (context?.status === "settled") return { replayOf: this.changeId };
      if (context?.status !== "running") throw new Error(`ContextChange ${this.changeId} is not running`);
      const openModel = Object.values(view.modelRuns).find(
        (run) => run.status !== "settled" && "changeId" in run.owner && run.owner.changeId === this.changeId,
      );
      if (openModel !== undefined) {
        throw new Error(`ContextChange ${this.changeId} still owns ModelRun ${openModel.modelRunId}`);
      }
      return transition([
        fact("context.settled", {
          changeId: this.changeId,
          kind: context.kind,
          outcome: "completed",
        }),
      ]);
    });
  }

  private async allocateModelRunId(): Promise<string> {
    if (this.#nextOrdinal === undefined) {
      const { view } = await this.session.load();
      const prefix = `${this.changeId}:model:`;
      this.#nextOrdinal =
        Object.values(view.modelRuns).reduce((next, run) => {
          if (!("changeId" in run.owner) || run.owner.changeId !== this.changeId) return next;
          if (!run.modelRunId.startsWith(prefix)) return next;
          const ordinal = Number(run.modelRunId.slice(prefix.length));
          return Number.isSafeInteger(ordinal) && ordinal >= next ? ordinal + 1 : next;
        }, 0) ?? 0;
    }
    return `${this.changeId}:model:${this.#nextOrdinal++}`;
  }
}
