import {
  RuntimeTurnAttemptOwnershipConflictError,
  turnInputs,
  SessionCommands,
  type UserPart,
} from "@repo/runtime-core";
import type { Experimental_SteeringMessageUIPart } from "ai";

import { ConflictError, NotFoundError } from "../../errors.js";
import type { Sessions } from "../../session-runtime.js";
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

function runClosedToInput() {
  return new ConflictError("agent run no longer accepts input", "agent_run_not_accepting_input");
}

export function createSteering({
  runtimeSession,
  getSessionAttachment,
}: Pick<Sessions, "runtimeSession" | "getSessionAttachment">) {
  async function acceptAgentRunInput(
    input: {
      sessionId: string;
      runId: string;
      principalId: string;
      clientMessageId: string;
      mode: RuntimeInputMode;
      parts: Experimental_SteeringMessageUIPart["parts"];
    },
    signal?: AbortSignal,
  ): Promise<AgentRunInputView> {
    signal?.throwIfAborted();
    const authorized = await Promise.all(
      input.parts.map((part) =>
        part.type === "file" ? authorizedUserFilePart(input.sessionId, part, getSessionAttachment) : part,
      ),
    );
    const parts = toUserParts(input.sessionId, authorized);
    const session = runtimeSession(input.sessionId);
    const result = await session
      .transition({ at: new Date().toISOString(), commitId: `${input.clientMessageId}:admitted` }, (view) => {
        const turn = view.turns[input.runId];
        if (!turn) throw new NotFoundError("agent run not found");
        if (!view.deliveries[input.clientMessageId] && turn.status !== "running") throw runClosedToInput();
        try {
          return SessionCommands.admitTurnInput(view, {
            turnId: input.runId,
            deliveryId: input.clientMessageId,
            mode: input.mode,
            parts,
            principal: { type: "user", id: input.principalId },
          });
        } catch (error) {
          if (view.deliveries[input.clientMessageId])
            throw new ConflictError("run input id is already bound to another command", "run_input_id_conflict");
          throw error;
        }
      })
      .catch((error: unknown) => {
        if (error instanceof RuntimeTurnAttemptOwnershipConflictError) throw runClosedToInput();
        throw error;
      });
    const projection = "projection" in result ? result.projection : await session.load();
    return inputViews(input.runId, projection.view).find((row) => row.clientMessageId === input.clientMessageId)!;
  }

  function inputViews(
    runId: string,
    view: Awaited<ReturnType<ReturnType<typeof runtimeSession>["load"]>>["view"],
  ): AgentRunInputView[] {
    return turnInputs(view, runId).map(({ delivery, mode, state }) => ({
      runId,
      mode,
      state,
      clientMessageId: delivery.deliveryId,
      text: display(delivery.parts ?? []),
      stepNumber: null,
      reason: delivery.reason ?? null,
    }));
  }

  async function getAgentRunInput(input: {
    sessionId: string;
    runId: string;
    clientMessageId: string;
  }): Promise<AgentRunInputView> {
    const projection = await runtimeSession(input.sessionId).load();
    const found = inputViews(input.runId, projection.view).find(
      (candidate) => candidate.clientMessageId === input.clientMessageId,
    );
    if (!found) throw new NotFoundError("run input not found");
    return found;
  }

  async function listAgentRunInputs(input: { sessionId: string; runId: string }): Promise<AgentRunInputView[]> {
    const projection = await runtimeSession(input.sessionId).load();
    if (!projection.view.turns[input.runId]) throw new NotFoundError("agent run not found");
    return inputViews(input.runId, projection.view);
  }

  return { acceptAgentRunInput, getAgentRunInput, listAgentRunInputs };
}
