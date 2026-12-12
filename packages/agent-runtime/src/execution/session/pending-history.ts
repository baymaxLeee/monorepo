import { getToolName, isToolUIPart, type UIMessage } from "ai";

import { toJsonValue } from "../../harness/call-facts.js";
import { fact, transition } from "../../harness/session-machine/commit.js";
import { admitAndReceive, turnIdForDelivery } from "../../harness/session-machine/transitions.js";
import { canonicalDigest } from "../../protocol/canonical.js";
import type { Principal } from "../../protocol/session-events/envelope.js";
import type { ImportedMessage, ImportedPart } from "../../protocol/session-events/families/delivery.js";
import type { RuntimeSession } from "./session.js";

function importPart(part: UIMessage["parts"][number]): ImportedPart[] {
  if (part.type === "step-start") return [part];
  if (part.type === "text") return [{ type: "text", text: part.text }];
  if (part.type === "file") {
    return [
      {
        type: "file",
        mediaType: part.mediaType,
        filename: part.filename,
        ...(/^https?:\/\//i.test(part.url) ? { url: part.url } : { unavailable: true as const }),
      },
    ];
  }
  if (!isToolUIPart(part) || (part.state === "output-available" && part.preliminary)) return [];
  if (part.state !== "output-available" && part.state !== "output-error" && part.state !== "output-denied") return [];
  const base = {
    type: "tool" as const,
    name: getToolName(part),
    input: part.input === undefined ? undefined : toJsonValue(part.input),
  };
  return part.state === "output-available"
    ? [{ ...base, output: toJsonValue(part.output) }]
    : [{ ...base, error: part.state === "output-error" ? part.errorText : "Tool execution denied" }];
}

/** Project the selected transcript to imported Delivery history. */
export function importedSessionHistory(
  messages: readonly Pick<UIMessage, "id" | "role" | "parts">[],
  sourceId: string,
): ImportedMessage[] {
  return messages.flatMap((message): ImportedMessage[] => {
    if (message.role !== "user" && message.role !== "assistant") return [];
    const parts = message.parts.flatMap(importPart);
    return [
      {
        id: message.id,
        role: message.role,
        parts,
        text: parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n"),
        ...(message.role === "assistant" && {
          metadata: { fork: { conversationId: sourceId, messageId: message.id } },
        }),
      },
    ];
  });
}

/** Install a fork in one commit so recovery can never execute the history import as a model Turn. */
export function importSessionFork(
  session: RuntimeSession,
  history: readonly ImportedMessage[],
  principal: Principal,
  at = new Date().toISOString(),
) {
  const deliveryId = `fork-delivery:${session.sessionId}`;
  const turnId = turnIdForDelivery(session.sessionId, deliveryId);
  return session.transition({ at, commitId: `${turnId}:imported` }, (view) => {
    const previous = view.deliveries[deliveryId];
    if (previous) {
      if (
        previous.turnId !== turnId ||
        previous.outcome !== "handled" ||
        canonicalDigest([previous.history ?? [], previous.principal]) !== canonicalDigest([history, principal])
      ) {
        throw new Error("Fork identity was reused for different history");
      }
      return { replayOf: turnId };
    }
    if (view.session.status !== "new") throw new Error("A fork requires a fresh destination Session");
    const admission = admitAndReceive(view, {
      turnId,
      delivery: { deliveryId, history, parts: [], principal, source: { channel: "fork" } },
    });
    if ("replayOf" in admission) throw new Error("Fork destination Turn already exists");
    return transition([
      ...admission.events,
      fact("delivery.settled", { deliveryId, turnId, outcome: "handled" }),
      fact("turn.settled", { turnId, outcome: "completed" }),
    ]);
  });
}
