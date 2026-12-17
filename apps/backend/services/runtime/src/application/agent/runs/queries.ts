import type { SessionContextSnapshot } from "@repo/runtime-core";

import { NotFoundError } from "../../errors.js";
import type { Sessions } from "../../session-runtime.js";
import { resumeActiveRunStream, detachedActiveRunResponse } from "../streams/live.js";
import type { AttemptStore } from "./ports.js";

export interface AgentRunTrace {
  runId: string;
  status: string;
  model: string;
  inputTokens: number | null;
  outputTokens: number | null;
  cachedInputTokens: number | null;
  reasoningTokens: number | null;
  totalTokens: number | null;
  contextWindow: number | null;
  steps: Array<{
    id: string;
    stepIndex: number;
    kind: string;
    status: string;
    summary: string | null;
    createdAt: string;
    finishedAt: string | null;
    inputTokens: number | null;
    outputTokens: number | null;
    totalTokens: number | null;
    contextSnapshot: SessionContextSnapshot | null;
  }>;
  toolCalls: Array<{
    id: string;
    stepIndex: number | null;
    toolName: string;
    status: "running" | "completed" | "failed";
    durationMs: number | null;
    error: string | null;
  }>;
}

export interface SessionContextView {
  contextWindow: number | null;
  autoCompactAt: number | null;
  usedTokens: number;
  estimated: boolean;
  compacted: boolean;
  categories: SessionContextSnapshot["categories"];
}

export function createRunQueries(
  { runtimeSession, getSessionRecord }: Pick<Sessions, "runtimeSession" | "getSessionRecord">,
  { getAgentRunById }: Pick<AttemptStore, "getAgentRunById">,
) {
  async function resumeAgentRunResponse(sessionId: string): Promise<Response> {
    await getSessionRecord(sessionId);
    const projection = await runtimeSession(sessionId).load();
    const turnId = projection.view.session.latestTurnId;
    const turn = turnId ? projection.view.turns[turnId] : undefined;
    if (!turnId || turn?.status !== "running") {
      return new Response(null, { status: 204, headers: { "x-agent-run-state": "idle" } });
    }
    const active = await getAgentRunById(turnId, sessionId);
    if (!active || active.status === "waiting") {
      return new Response(null, { status: 204, headers: { "x-agent-run-state": "idle" } });
    }
    return (
      resumeActiveRunStream(sessionId, active.id, active.attemptEpoch) ??
      detachedActiveRunResponse(active.id, 204, active.attemptEpoch)
    );
  }

  function assertRunAccess(sessionId: string, run: { sessionId: string }): void {
    if (run.sessionId !== sessionId) {
      throw new NotFoundError("agent run not found");
    }
  }

  async function getAgentRunTrace(sessionId: string, runId: string): Promise<AgentRunTrace> {
    const businessRun = await getAgentRunById(runId, sessionId);
    if (!businessRun) {
      throw new NotFoundError("agent run not found");
    }
    assertRunAccess(sessionId, businessRun);
    const projection = await runtimeSession(sessionId).load();
    const modelRuns = Object.values(projection.view.modelRuns)
      .filter((modelRun) => "turnId" in modelRun.owner && modelRun.owner.turnId === runId)
      .sort((left, right) => (left.ordinal ?? 0) - (right.ordinal ?? 0));
    const modelRunIds = new Set(modelRuns.map((modelRun) => modelRun.modelRunId));
    const calls = Object.values(projection.view.calls).filter(
      (call) => "modelRunId" in call.owner && modelRunIds.has(call.owner.modelRunId),
    );
    const usage = modelRuns.reduce(
      (total, modelRun) => ({
        inputTokens: (total.inputTokens ?? 0) + (modelRun.usage?.inputTokens ?? 0),
        outputTokens: (total.outputTokens ?? 0) + (modelRun.usage?.outputTokens ?? 0),
        totalTokens:
          (total.totalTokens ?? 0) + (modelRun.usage ? modelRun.usage.inputTokens + modelRun.usage.outputTokens : 0),
      }),
      { inputTokens: 0, outputTokens: 0, totalTokens: 0 } as {
        inputTokens: number | null;
        outputTokens: number | null;
        totalTokens: number | null;
      },
    );
    return {
      runId,
      status: businessRun.status,
      model: modelRuns.at(-1)?.modelId ?? "",
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cachedInputTokens: null,
      reasoningTokens: null,
      totalTokens: usage.totalTokens,
      contextWindow: null,
      steps: modelRuns.map((modelRun, index) => ({
        id: modelRun.modelRunId,
        stepIndex: modelRun.ordinal ?? index,
        kind: "model",
        status: modelRun.status === "settled" ? (modelRun.outcome === "completed" ? "completed" : "failed") : "running",
        summary: modelRun.finishReason ?? modelRun.error?.message ?? null,
        createdAt: modelRun.startedAt,
        finishedAt: modelRun.endedAt ?? null,
        inputTokens: modelRun.usage?.inputTokens ?? null,
        outputTokens: modelRun.usage?.outputTokens ?? null,
        totalTokens: modelRun.usage === undefined ? null : modelRun.usage.inputTokens + modelRun.usage.outputTokens,
        contextSnapshot: null,
      })),
      toolCalls: calls.map((call) => {
        const modelRun = "modelRunId" in call.owner ? projection.view.modelRuns[call.owner.modelRunId] : undefined;
        return {
          id: call.callId,
          stepIndex: modelRun?.ordinal ?? null,
          toolName: call.capability.name,
          status: call.status === "settled" ? (call.outcome === "completed" ? "completed" : "failed") : "running",
          durationMs:
            call.endedAt === undefined
              ? null
              : Math.max(0, new Date(call.endedAt).getTime() - new Date(call.startedAt).getTime()),
          error: call.error?.message ?? call.reason ?? null,
        };
      }),
    };
  }

  async function getSessionContext(sessionId: string): Promise<{ context: SessionContextView | null }> {
    await getSessionRecord(sessionId);
    const projection = await runtimeSession(sessionId).load();
    const latest = Object.values(projection.view.modelRuns)
      .filter((modelRun) => modelRun.status === "settled" && modelRun.usage?.inputTokens != null)
      .sort((left, right) => right.introducedAt - left.introducedAt)[0];
    if (!latest?.usage?.inputTokens) return { context: null };
    return {
      context: {
        contextWindow: null,
        autoCompactAt: null,
        usedTokens: latest.usage.inputTokens,
        estimated: false,
        compacted: Object.keys(projection.view.contextChanges).length > 0,
        categories: [{ id: "session", tokens: latest.usage.inputTokens }],
      },
    };
  }

  return { getSessionContext, getAgentRunTrace, resumeAgentRunResponse };
}
