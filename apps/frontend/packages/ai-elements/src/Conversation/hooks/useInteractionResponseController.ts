import { useCallback, useMemo, useRef, useState } from "react";

export interface InteractionResponseValue {
  readonly optionId?: string;
  readonly text?: string;
  readonly data?: unknown;
}

export interface InteractionResponseCommand {
  readonly sourceSessionId: string;
  readonly interactionId: string;
  readonly subjectRevision: number;
  readonly idempotencyKey: string;
  readonly value: InteractionResponseValue;
}

export type SubmitInteractionResponse = (command: InteractionResponseCommand) => Promise<void | boolean>;

/**
 * A Runtime projection binding for one rendered tool part. Message and tool IDs
 * select the card only; the response command is always bound by Interaction.
 */
export interface InteractionPresentationBinding {
  readonly sourceSessionId: string;
  readonly assistantMessageId: string;
  readonly toolCallId: string;
  readonly interactionId: string;
  readonly subjectRevision: number;
  readonly idempotencyKey: string;
  readonly status: "open" | "settled";
  readonly approvalOptions?: {
    readonly acceptOptionId: string;
    readonly declineOptionId: string;
    readonly sessionOptionId?: string;
  };
}

export interface InteractionResponseController {
  bindingFor(assistantMessageId: string, toolCallId: string): InteractionPresentationBinding | undefined;
  canSubmit(binding: InteractionPresentationBinding): boolean;
  submit(binding: InteractionPresentationBinding, value: InteractionResponseValue): Promise<boolean>;
  submitTreeApproval(binding: InteractionPresentationBinding, value: InteractionResponseValue): Promise<boolean>;
}

function displayKey(assistantMessageId: string, toolCallId: string) {
  return `${assistantMessageId}\u0000${toolCallId}`;
}

function responseKey(binding: InteractionPresentationBinding) {
  return `${binding.sourceSessionId}\u0000${binding.interactionId}\u0000${binding.subjectRevision}\u0000${binding.idempotencyKey}`;
}

function validBinding(binding: InteractionPresentationBinding) {
  return (
    binding.status === "open" &&
    binding.sourceSessionId.length > 0 &&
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
    left.sourceSessionId === right.sourceSessionId &&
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

const EMPTY_BINDINGS: readonly InteractionPresentationBinding[] = [];

export function useInteractionResponseController({
  conversationId,
  bindings = EMPTY_BINDINGS,
  submitInteractionResponse,
}: {
  conversationId: string;
  bindings?: readonly InteractionPresentationBinding[];
  submitInteractionResponse?: SubmitInteractionResponse;
}): InteractionResponseController {
  const bindingIndex = useMemo(() => indexBindings(bindings), [bindings]);
  const bindingIndexRef = useRef(bindingIndex);
  const submitPortRef = useRef(submitInteractionResponse);
  const conversationRef = useRef(conversationId);
  conversationRef.current = conversationId;
  const pending = useMemo(() => new Set<string>(), [conversationId]);
  const [revision, render] = useState(0);
  bindingIndexRef.current = bindingIndex;
  submitPortRef.current = submitInteractionResponse;

  const bindingFor = useCallback((assistantMessageId: string, toolCallId: string) => {
    return bindingIndexRef.current.get(displayKey(assistantMessageId, toolCallId)) ?? undefined;
  }, []);

  const canSubmit = useCallback(
    (binding: InteractionPresentationBinding) => {
      const current = bindingIndexRef.current.get(displayKey(binding.assistantMessageId, binding.toolCallId));
      const key = responseKey(binding);
      return (
        conversationRef.current === conversationId &&
        submitPortRef.current !== undefined &&
        current !== null &&
        current !== undefined &&
        sameBinding(current, binding) &&
        !pending.has(key)
      );
    },
    [conversationId, pending],
  );

  const submitBound = useCallback(
    async (
      binding: InteractionPresentationBinding,
      value: InteractionResponseValue,
      requireDisplayBinding: boolean,
    ) => {
      const port = submitPortRef.current;
      if (!port || !validBinding(binding) || (requireDisplayBinding && !canSubmit(binding))) return false;
      const key = responseKey(binding);
      if (pending.has(key)) return false;
      pending.add(key);
      render((revision) => revision + 1);
      try {
        const result = await port({
          sourceSessionId: binding.sourceSessionId,
          interactionId: binding.interactionId,
          subjectRevision: binding.subjectRevision,
          idempotencyKey: binding.idempotencyKey,
          value,
        });
        return result !== false;
      } finally {
        pending.delete(key);
        render((revision) => revision + 1);
      }
    },
    [canSubmit, pending],
  );

  const submit = useCallback(
    (binding: InteractionPresentationBinding, value: InteractionResponseValue) => submitBound(binding, value, true),
    [submitBound],
  );
  const submitTreeApproval = useCallback(
    (binding: InteractionPresentationBinding, value: InteractionResponseValue) =>
      binding.approvalOptions ? submitBound(binding, value, false) : Promise.resolve(false),
    [submitBound],
  );

  return useMemo(
    () => ({ bindingFor, canSubmit, submit, submitTreeApproval }),
    [bindingIndex, bindingFor, canSubmit, revision, submit, submitTreeApproval],
  );
}
