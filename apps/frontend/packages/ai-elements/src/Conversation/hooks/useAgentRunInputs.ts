import type { Experimental_SteeringMessageUIPart } from "ai";
import { useCallback, useEffect, useMemo, useState } from "react";

import type { PendingAgentInput } from "../components/PendingInputStack";
import { type AgentRunInputStatus, useConversationProduct } from "../lib/product";
import { useIdempotentSubmission } from "./useIdempotentSubmission";

type PendingInput = AgentRunInputStatus;

function samePendingInput(previous: PendingInput, next: PendingInput) {
  return (
    previous.clientMessageId === next.clientMessageId &&
    previous.mode === next.mode &&
    previous.reason === next.reason &&
    previous.runId === next.runId &&
    previous.state === next.state &&
    previous.stepNumber === next.stepNumber &&
    previous.text === next.text
  );
}

export function reconcilePendingInputs(current: PendingInput[], results: readonly (PendingInput | null)[]) {
  const updates = new Map(results.filter((input) => input !== null).map((input) => [input.clientMessageId, input]));
  let changed = false;
  const next = current.flatMap((input) => {
    const update = updates.get(input.clientMessageId);
    if (!update) return [input];
    if (update.state === "delivered") {
      changed = true;
      return [];
    }
    if (samePendingInput(input, update)) return [input];
    changed = true;
    return [update];
  });
  return changed ? next : current;
}

export function removeDeliveredPendingInputs(current: PendingInput[], deliveredIds: ReadonlySet<string>) {
  if (deliveredIds.size === 0) return current;
  const next = current.filter((input) => !deliveredIds.has(input.clientMessageId));
  return next.length === current.length ? current : next;
}

export function useAgentRunInputs({
  conversationId,
  activeRunId,
  recoveryRunId,
  onAdmitted,
}: {
  conversationId: string;
  activeRunId: string | null;
  recoveryRunId: string | null;
  onAdmitted: () => void;
}) {
  const { api } = useConversationProduct();
  const [pending, setPending] = useState<PendingInput[]>([]);

  useEffect(() => {
    setPending((current) => current.filter((input) => input.runId === recoveryRunId));
  }, [conversationId, recoveryRunId]);

  useEffect(() => {
    if (!recoveryRunId) return;
    let active = true;
    void api
      .listConversationAgentRunInputs(conversationId, recoveryRunId, { skipErrorNotify: true })
      .then((inputs) => {
        if (!active) return;
        setPending((current) => {
          const recovered = new Map(inputs.map((input) => [input.clientMessageId, input] as const));
          for (const input of current) {
            if (input.runId === recoveryRunId && !recovered.has(input.clientMessageId))
              recovered.set(input.clientMessageId, input);
          }
          return [...recovered.values()].filter((input) => input.state !== "delivered");
        });
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [conversationId, recoveryRunId]);

  const submitDraft = useIdempotentSubmission();
  const admit = useCallback(
    async (parts: Experimental_SteeringMessageUIPart["parts"], mode: "follow-up" | "next-turn" = "follow-up") => {
      if (!activeRunId) throw new Error("当前运行标识尚未确认，请稍后重试");
      return submitDraft(JSON.stringify([conversationId, activeRunId, mode, parts]), async (clientMessageId) => {
        const input = await api.submitConversationAgentRunInput(
          conversationId,
          activeRunId,
          {
            expected_run_id: activeRunId,
            client_message_id: clientMessageId,
            parts,
            mode,
          },
          { skipErrorNotify: true },
        );
        onAdmitted();
        setPending((current) =>
          current.some((item) => item.clientMessageId === input.clientMessageId) ? current : [...current, input],
        );
      });
    },
    [activeRunId, api, conversationId, onAdmitted, submitDraft],
  );

  const acknowledgeDelivered = useCallback((deliveredIds: ReadonlySet<string>) => {
    setPending((current) => removeDeliveredPendingInputs(current, deliveredIds));
  }, []);

  useEffect(() => {
    const pollable = pending.filter((input) => input.runId === recoveryRunId && input.state === "accepted");
    if (pollable.length === 0) return;
    let cancelled = false;
    let timer: number;
    const poll = async () => {
      const results = await Promise.all(
        pollable.map((input) =>
          api
            .getConversationAgentRunInput(conversationId, input.runId, input.clientMessageId, {
              skipErrorNotify: true,
            })
            .catch(() => null),
        ),
      );
      if (cancelled) return;
      setPending((current) => reconcilePendingInputs(current, results));
      timer = window.setTimeout(poll, 250);
    };
    timer = window.setTimeout(poll, 250);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [conversationId, recoveryRunId, pending]);

  const visible = useMemo<PendingAgentInput[]>(
    () =>
      pending.flatMap((input) =>
        input.runId === recoveryRunId && input.state !== "delivered"
          ? [
              {
                id: input.clientMessageId,
                text: input.text,
                mode: input.mode,
                state: input.state,
              },
            ]
          : [],
      ),
    [pending, recoveryRunId],
  );

  return { acknowledgeDelivered, admit, pendingInputs: visible };
}
