import { useCallback, useEffect, useMemo, useRef, useState } from "react";

export interface InteractionResponseValue {
  readonly optionId?: string;
  readonly text?: string;
  readonly data?: unknown;
}

export interface InteractionResponseCommand {
  readonly interactionId: string;
  readonly subjectRevision: number;
  readonly idempotencyKey: string;
  readonly value: InteractionResponseValue;
}

export type SubmitInteractionResponse = (command: InteractionResponseCommand) => Promise<void>;

/**
 * A Runtime projection binding for one rendered tool part. Message and tool IDs
 * select the card only; the response command is always bound by Interaction.
 */
export interface InteractionPresentationBinding {
  readonly assistantMessageId: string;
  readonly toolCallId: string;
  readonly interactionId: string;
  readonly subjectRevision: number;
  readonly idempotencyKey: string;
  readonly status: "open" | "settled";
  readonly approvalOptions?: {
    readonly acceptOptionId: string;
    readonly declineOptionId: string;
  };
}

export interface InteractionResponseController {
  bindingFor(assistantMessageId: string, toolCallId: string): InteractionPresentationBinding | undefined;
  canSubmit(binding: InteractionPresentationBinding): boolean;
  submit(binding: InteractionPresentationBinding, value: InteractionResponseValue): Promise<boolean>;
}

function displayKey(assistantMessageId: string, toolCallId: string) {
  return `${assistantMessageId}\u0000${toolCallId}`;
}

function responseKey(binding: InteractionPresentationBinding) {
  return `${binding.interactionId}\u0000${binding.subjectRevision}\u0000${binding.idempotencyKey}`;
}

function validBinding(binding: InteractionPresentationBinding) {
  return (
    binding.status === "open" &&
    binding.assistantMessageId.length > 0 &&
    binding.toolCallId.length > 0 &&
    binding.interactionId.length > 0 &&
    Number.isSafeInteger(binding.subjectRevision) &&
    binding.subjectRevision >= 0 &&
    binding.idempotencyKey.length > 0
  );
}

function sameBinding(left: InteractionPresentationBinding, right: InteractionPresentationBinding) {
  return (
    left.assistantMessageId === right.assistantMessageId &&
    left.toolCallId === right.toolCallId &&
    left.interactionId === right.interactionId &&
    left.subjectRevision === right.subjectRevision &&
    left.idempotencyKey === right.idempotencyKey &&
    left.status === right.status
  );
}

function indexBindings(bindings: readonly InteractionPresentationBinding[]) {
  const index = new Map<string, InteractionPresentationBinding | null>();
  for (const binding of bindings) {
    if (!validBinding(binding)) continue;
    const key = displayKey(binding.assistantMessageId, binding.toolCallId);
    // Ambiguous display ownership is not actionable. The Runtime projection
    // must provide exactly one open Interaction for a rendered tool part.
    index.set(key, index.has(key) ? null : binding);
  }
  return index;
}

export function useInteractionResponseController({
  conversationId,
  bindings = [],
  submitInteractionResponse,
}: {
  conversationId: string;
  bindings?: readonly InteractionPresentationBinding[];
  submitInteractionResponse?: SubmitInteractionResponse;
}): InteractionResponseController {
  const bindingIndex = useMemo(() => indexBindings(bindings), [bindings]);
  const bindingIndexRef = useRef(bindingIndex);
  const submitPortRef = useRef(submitInteractionResponse);
  const pendingRef = useRef(new Set<string>());
  const submittedRef = useRef(new Set<string>());
  const [, render] = useState(0);
  bindingIndexRef.current = bindingIndex;
  submitPortRef.current = submitInteractionResponse;

  useEffect(() => {
    pendingRef.current.clear();
    submittedRef.current.clear();
    render((revision) => revision + 1);
  }, [conversationId]);

  const bindingFor = useCallback((assistantMessageId: string, toolCallId: string) => {
    return bindingIndexRef.current.get(displayKey(assistantMessageId, toolCallId)) ?? undefined;
  }, []);

  const canSubmit = useCallback((binding: InteractionPresentationBinding) => {
    const current = bindingIndexRef.current.get(displayKey(binding.assistantMessageId, binding.toolCallId));
    const key = responseKey(binding);
    return (
      submitPortRef.current !== undefined &&
      current !== null &&
      current !== undefined &&
      sameBinding(current, binding) &&
      !pendingRef.current.has(key) &&
      !submittedRef.current.has(key)
    );
  }, []);

  const submit = useCallback(
    async (binding: InteractionPresentationBinding, value: InteractionResponseValue) => {
      const port = submitPortRef.current;
      if (!port || !canSubmit(binding)) return false;
      const key = responseKey(binding);
      pendingRef.current.add(key);
      render((revision) => revision + 1);
      try {
        await port({
          interactionId: binding.interactionId,
          subjectRevision: binding.subjectRevision,
          idempotencyKey: binding.idempotencyKey,
          value,
        });
        submittedRef.current.add(key);
        return true;
      } finally {
        pendingRef.current.delete(key);
        render((revision) => revision + 1);
      }
    },
    [canSubmit],
  );

  return useMemo(() => ({ bindingFor, canSubmit, submit }), [bindingFor, canSubmit, submit]);
}
