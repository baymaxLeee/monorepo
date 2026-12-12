import { pendingProviderCallIds } from "#kernel/projection.js";

import { isContextWindowExceeded } from "../context/overflow.js";
import { LENGTH_CONTINUATION_PROMPT, type SessionAction } from "../execution/core/kernel-host.js";
import type { StoredRuntimeSession } from "../execution/session/session.js";
import type { SessionHostPorts, SessionProgramScope } from "../execution/session/turn-step-types.js";
import type { RuntimeTurnAttemptOwnership } from "../hosts/fenced/storage.js";
import { sampleWithSteering } from "./generation-steering.js";
import { prepareBoundary } from "./inbox.js";
import type { HostTransitions } from "./session-machine/host-transitions.js";

/** Freeze one request per ModelRun, including tools and effective model settings. */
export class GenerationTask {
  constructor(
    private readonly session: StoredRuntimeSession,
    private readonly owner: RuntimeTurnAttemptOwnership,
    private readonly host: SessionHostPorts,
  ) {}

  async request(
    action: Extract<SessionAction, { readonly type: "invoke-model" | "continue-model" | "resume-model" }>,
    scope: SessionProgramScope,
    bindExecution: () => Promise<HostTransitions>,
  ): Promise<"progressed" | "recheck"> {
    const pending = pendingProviderCallIds(scope.view, action.turnId);
    const canSteer = pending.size === 0;
    const needsRecheck = async () =>
      canSteer && prepareBoundary((await this.session.load()).view, action.turnId).steering.length > 0;
    const run = await this.host.modelTransport(action, scope, pending);
    const execution = await bindExecution();
    const modelRunId = action.type === "resume-model" ? action.modelRunId : execution.modelRunId(action.stepNumber);
    let projection = await this.host.contextEngine.prepare(
      this.session.forTurnAttempt(this.owner.turnId, this.owner.attemptEpoch),
      scope.view,
      modelRunId,
      run,
      scope.signal,
    );
    scope.signal?.throwIfAborted();
    if (await needsRecheck()) return "recheck";
    if (action.type === "resume-model") {
      await execution.resumeModelRun({
        modelRunId: action.modelRunId,
        attempt: action.attempt,
        modelId: run.modelId,
        error: { code: "MODEL_RUN_INTERRUPTED", message: "The previous provider attempt did not settle." },
      });
    } else {
      await execution.beginModelRun({
        stepNumber: action.stepNumber,
        continuation: action.type === "continue-model" ? action.continuation : undefined,
        settingsRevision: run.settingsRevision,
        modelId: run.modelId,
      });
    }
    await run.claim(modelRunId, "start");
    const continuation =
      action.type === "continue-model" || scope.view.modelRuns[modelRunId]?.continuation !== undefined;
    let acceptedOutput = false;
    const sample = () =>
      sampleWithSteering(
        this.session,
        scope,
        action.turnId,
        modelRunId,
        canSteer,
        (signal, onOutput) =>
          run.invoke(
            projection.messages,
            signal,
            onOutput,
            projection.inputTokens,
            continuation ? LENGTH_CONTINUATION_PROMPT : undefined,
          ),
        () => {
          acceptedOutput = true;
        },
      );
    let result: Awaited<ReturnType<typeof sample>>;
    try {
      result = await sample();
    } catch (error) {
      if (acceptedOutput || !isContextWindowExceeded(error)) throw error;
      projection = await this.host.contextEngine.prepare(
        this.session.forTurnAttempt(this.owner.turnId, this.owner.attemptEpoch),
        (await this.session.load()).view,
        modelRunId,
        run,
        scope.signal,
        true,
      );
      scope.signal?.throwIfAborted();
      if (await needsRecheck()) return "recheck";
      await run.claim(modelRunId, "reproject");
      result = await sample();
    }
    if (!result) return "recheck";
    await execution.recordModelRun(result);
    return "progressed";
  }
}
