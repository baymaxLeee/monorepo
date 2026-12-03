import { isDeepStrictEqual } from "node:util";

import { SessionKernel, type UserPart } from "@repo/agent-runtime";
import type { Experimental_SteeringMessageUIPart } from "ai";
import { and, eq, gt } from "drizzle-orm";

import { getDb } from "../../../infrastructure/persistence/index.js";
import { sessionTurnLeases, sessionTurns } from "../../../infrastructure/persistence/schema.js";
import { ConflictError, NotFoundError } from "../../errors.js";
import { runtimeSession } from "../../session-runtime.js";
import { authorizedUserFilePart, sessionFileIdFromUrl } from "../context/file-parts.js";

export type RuntimeInputMode = "follow-up" | "next-turn";

export type AgentRunInputState = "accepted" | "delivered" | "not_delivered";
export interface AgentRunInputView {
  clientMessageId: string;
  runId: string;
  mode: RuntimeInputMode;
  text: string;
  state: AgentRunInputState;
  stepNumber: number | null;
  reason: string | null;
}
function control(mode: RuntimeInputMode): string {
  return `turn-input:${mode}`;
}

function modeFromControl(value: unknown): RuntimeInputMode | null {
  return value === control("follow-up") ? "follow-up" : value === control("next-turn") ? "next-turn" : null;
}

function display(parts: readonly UserPart[]): string {
  return parts.map((part) => (part.kind === "text" ? part.text : (part.filename ?? part.ref ?? "file"))).join(" ");
}

function toUserParts(sessionId: string, parts: Experimental_SteeringMessageUIPart["parts"]): UserPart[] {
  return parts.map((part) => {
    if (part.type === "text") return { kind: "text", text: part.text };
    const ref = sessionFileIdFromUrl(part.url, sessionId);
    if (!ref) throw new ConflictError("invalid session attachment reference", "invalid_turn_input");
    return { kind: "file", ref, filename: part.filename, mediaType: part.mediaType };
  });
}

export async function acceptAgentRunInput(
  input: {
    sessionId: string;
    runId: string;
    clientMessageId: string;
    mode: RuntimeInputMode;
    parts: Experimental_SteeringMessageUIPart["parts"];
  },
  signal?: AbortSignal,
): Promise<AgentRunInputView> {
  signal?.throwIfAborted();
  const [authorized, projection, lease] = await Promise.all([
    Promise.all(
      input.parts.map((part) =>
        part.type === "file" ? authorizedUserFilePart(input.sessionId, part) : Promise.resolve(part),
      ),
    ),
    runtimeSession(input.sessionId).load(),
    getDb()
      .select()
      .from(sessionTurnLeases)
      .where(
        and(
          eq(sessionTurnLeases.sessionId, input.sessionId),
          eq(sessionTurnLeases.turnId, input.runId),
          gt(sessionTurnLeases.expiresAt, new Date()),
        ),
      )
      .limit(1),
  ]);
  const turn = projection.view.turns[input.runId];
  if (!turn) throw new NotFoundError("agent run not found");
  if (turn.status !== "running" || lease.length === 0) {
    throw new ConflictError("agent run no longer accepts input", "agent_run_not_accepting_input");
  }
  const parts = toUserParts(input.sessionId, authorized);
  const existing = projection.view.deliveries[input.clientMessageId];
  if (existing) {
    const existingMode =
      existing.source && "control" in existing.source ? modeFromControl(existing.source.control) : null;
    if (existingMode !== input.mode || !isDeepStrictEqual(existing.parts, parts)) {
      throw new ConflictError("run input id is already bound to different content", "run_input_id_conflict");
    }
    return {
      clientMessageId: input.clientMessageId,
      runId: input.runId,
      mode: input.mode,
      text: display(parts),
      state:
        existing.status === "admitted" ? "accepted" : existing.status === "consumed" ? "delivered" : "not_delivered",
      stepNumber: null,
      reason: existing.reason ?? null,
    };
  }
  await runtimeSession(input.sessionId).transition(
    { at: new Date().toISOString(), commitId: `${input.clientMessageId}:admitted` },
    (view) =>
      SessionKernel.admitTurnInput(view, {
        turnId: input.runId,
        deliveryId: input.clientMessageId,
        mode: input.mode,
        parts,
        principal: { id: "conversation-user", type: "user" },
      }),
  );
  return {
    clientMessageId: input.clientMessageId,
    runId: input.runId,
    mode: input.mode,
    text: display(parts),
    state: "accepted",
    stepNumber: null,
    reason: null,
  };
}

function inputViews(
  sessionId: string,
  runId: string,
  view: Awaited<ReturnType<ReturnType<typeof runtimeSession>["load"]>>["view"],
): AgentRunInputView[] {
  return Object.values(view.deliveries).flatMap((delivery) => {
    const mode = delivery.source && "control" in delivery.source ? modeFromControl(delivery.source.control) : null;
    if (!mode || (delivery.turnId !== undefined && delivery.turnId !== runId)) return [];
    const parts = delivery.parts ?? [];
    return [
      {
        clientMessageId: delivery.deliveryId,
        runId,
        mode,
        text: display(parts),
        state:
          delivery.status === "admitted"
            ? ("accepted" as const)
            : delivery.status === "consumed"
              ? ("delivered" as const)
              : ("not_delivered" as const),
        stepNumber: null,
        reason: delivery.reason ?? null,
      },
    ];
  });
}

export async function getAgentRunInput(input: {
  sessionId: string;
  runId: string;
  clientMessageId: string;
}): Promise<AgentRunInputView> {
  const projection = await runtimeSession(input.sessionId).load();
  const found = inputViews(input.sessionId, input.runId, projection.view).find(
    (candidate) => candidate.clientMessageId === input.clientMessageId,
  );
  if (!found) throw new NotFoundError("run input not found");
  return found;
}

export async function listAgentRunInputs(input: { sessionId: string; runId: string }): Promise<AgentRunInputView[]> {
  const projection = await runtimeSession(input.sessionId).load();
  if (!projection.view.turns[input.runId]) throw new NotFoundError("agent run not found");
  return inputViews(input.sessionId, input.runId, projection.view);
}
