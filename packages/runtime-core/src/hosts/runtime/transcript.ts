import {
  callTurn,
  conversation,
  isAgentMessageSource,
  isSessionForkImport,
  isTurnFollowUp,
  isVisibleAgentMessage,
  openingDelivery,
} from "../../protocol/session-projection/selectors.js";
import type { CallRow, ContentPartRow, DeliveryRow, SessionView } from "../../protocol/session-projection/tables.js";

type TranscriptPart =
  | { type: "step-start" }
  | { type: "content"; row: ContentPartRow }
  | { type: "result"; call: CallRow }
  | { type: "call"; call: CallRow }
  | { type: "supplement"; delivery: DeliveryRow };

interface PlacedPart {
  readonly position: number;
  readonly index: number;
  readonly rank: number;
  readonly ordinal: number;
  readonly part: TranscriptPart;
}

export function visibleDeliveryId(delivery: Pick<DeliveryRow, "deliveryId" | "source">): string {
  return isVisibleAgentMessage(delivery.source)
    ? `agent-message-${delivery.source!.agentMessage.sender}:${delivery.deliveryId}`
    : delivery.deliveryId;
}

export function isSupersededCall(call: CallRow) {
  return call.outcome === "abandoned" && call.reason !== "execution-outcome-unknown";
}

type TranscriptEntry =
  | { type: "history"; delivery: DeliveryRow }
  | { type: "user"; delivery: DeliveryRow }
  | { type: "assistant"; turnId: string; parts: TranscriptPart[] };

/** Order journal facts once. Keep Calls and Deliveries intact until each consumer has read its own fields. */
export function* sessionTranscript(view: SessionView): Generator<TranscriptEntry> {
  const deliveriesByTurn = Map.groupBy(Object.values(view.deliveries), (delivery) => delivery.turnId);
  const modelsByTurn = Map.groupBy(Object.values(view.modelRuns), (model) =>
    "turnId" in model.owner ? model.owner.turnId : undefined,
  );
  const callsByTurn = Map.groupBy(Object.values(view.calls), (call) => callTurn(view, call));
  const contentByTurn = Map.groupBy(Object.values(view.contentParts), (content) => {
    const model = content.modelRunId === undefined ? undefined : view.modelRuns[content.modelRunId];
    return content.turnId ?? (model && "turnId" in model.owner ? model.owner.turnId : undefined);
  });
  for (const turn of conversation(view)) {
    const deliveries = deliveriesByTurn.get(turn.turnId) ?? [];
    const initial = openingDelivery(view, turn.turnId);
    if (initial !== undefined) {
      if (initial.history?.length) yield { type: "history", delivery: initial };
      if (initial.turnId === turn.turnId && isSessionForkImport(initial) && turn.outcome === "completed") continue;
      if (
        (initial.parts?.length ?? 0) > 0 &&
        (isVisibleAgentMessage(initial.source) || !isAgentMessageSource(initial.source))
      ) {
        yield { type: "user", delivery: initial };
      }
    }

    const placed: PlacedPart[] = [];
    for (const model of modelsByTurn.get(turn.turnId) ?? []) {
      if (model.status !== "requested") {
        placed.push({
          position: model.introducedAt,
          index: model.introducedIndex,
          rank: -1,
          ordinal: -1,
          part: { type: "step-start" },
        });
      }
    }
    for (const delivery of deliveries) {
      if (
        delivery === initial ||
        (!isTurnFollowUp(delivery.source, turn.turnId) && !isVisibleAgentMessage(delivery.source)) ||
        !delivery.parts?.length
      )
        continue;
      if (
        delivery.status === "settled" &&
        (delivery.outcome === "ignored" || delivery.outcome === "refused" || delivery.outcome === "failed")
      ) {
        continue;
      }
      placed.push({
        position: delivery.consumedAt ?? delivery.introducedAt,
        index: delivery.consumedIndex ?? delivery.introducedIndex,
        rank: 2,
        ordinal: 0,
        part: { type: "supplement", delivery },
      });
    }
    for (const row of contentByTurn.get(turn.turnId) ?? []) {
      placed.push({
        position: row.introducedAt,
        index: row.introducedIndex,
        rank: 0,
        ordinal: row.ordinal ?? Number.MAX_SAFE_INTEGER,
        part: { type: "content", row },
      });
    }
    for (const call of callsByTurn.get(turn.turnId) ?? []) {
      if (isSupersededCall(call)) continue;
      placed.push({
        position: call.introducedAt,
        index: call.introducedIndex,
        rank: 1,
        ordinal: call.ordinal,
        part: { type: "call", call },
      });
      // Results have a journal commit position and index, not a model request ordinal.
      if (call.status === "settled")
        placed.push({
          position: call.closedAt!,
          index: call.closedIndex!,
          rank: 1,
          ordinal: Number.MAX_SAFE_INTEGER,
          part: { type: "result", call },
        });
    }
    placed.sort(
      (left, right) =>
        left.position - right.position ||
        left.ordinal - right.ordinal ||
        left.rank - right.rank ||
        left.index - right.index,
    );
    if (placed.length > 0 || turn.status === "running" || turn.status === "settled") {
      yield { type: "assistant", turnId: turn.turnId, parts: placed.map((item) => item.part) };
    }
  }
}
