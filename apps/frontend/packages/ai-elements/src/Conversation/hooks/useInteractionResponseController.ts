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

export type InteractionResponsePresentationState = "idle" | "submitting" | "accepted";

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
  readonly request: {
    readonly kind:
      | "approval"
      | "network-approval"
      | "permission-grant"
      | "question"
      | "client-result"
      | "sign-in"
      | "budget";
    readonly prompt: string;
    readonly proposedExecPolicyAmendment?: { readonly command: readonly string[] };
    readonly title?: string;
    readonly options?: readonly {
      readonly id: string;
      readonly label: string;
      readonly description?: string;
      readonly style?: "primary" | "danger" | "default";
    }[];
    readonly allowFreeform?: boolean;
    readonly display?: "confirmation" | "select" | "text";
    readonly initialOptionId?: string;
    readonly link?: { readonly url: string; readonly label?: string };
    readonly signIn?: { readonly url?: string; readonly userCode?: string; readonly instructions?: string };
  };
  readonly approvalOptions?: {
    readonly acceptOptionId: string;
    readonly declineOptionId: string;
    readonly sessionOptionId?: string;
  };
}

export interface InteractionResponseController {
  readonly bindings: readonly InteractionPresentationBinding[];
  bindingsFor(assistantMessageId: string, toolCallId: string): readonly InteractionPresentationBinding[];
  responseStateFor(
    assistantMessageId: string,
    toolCallId: string,
    binding?: InteractionPresentationBinding,
  ): InteractionResponsePresentationState;
  canSubmit(binding: InteractionPresentationBinding): boolean;
  submit(binding: InteractionPresentationBinding, value: InteractionResponseValue): Promise<boolean>;
}

function displayKey(assistantMessageId: string, toolCallId: string) {
  return `${assistantMessageId}\u0000${toolCallId}`;
}

function responseKey(
  binding: Pick<
    InteractionPresentationBinding,
    "sourceSessionId" | "interactionId" | "subjectRevision" | "idempotencyKey"
  >,
) {
  return `${binding.sourceSessionId}\u0000${binding.interactionId}\u0000${binding.subjectRevision}\u0000${binding.idempotencyKey}`;
}

/** Apply a source-owned Interaction to the current presentation, including replay. */
export function updateInteractionBindings(
  current: readonly InteractionPresentationBinding[],
  next:
    | InteractionPresentationBinding
    | (Pick<
        InteractionPresentationBinding,
        "sourceSessionId" | "interactionId" | "subjectRevision" | "idempotencyKey"
      > & { status: "settled" }),
) {
  const key = responseKey(next);
  const other = current.filter((binding) => responseKey(binding) !== key);
  if (next.status === "open") other.push(next);
  return other;
}

function acceptedResponseFor(
  accepted: Map<string, Set<string>>,
  key: string,
  current: readonly InteractionPresentationBinding[],
) {
  const acceptedResponses = accepted.get(key);
  if (
    acceptedResponses &&
    current.length > 0 &&
    !current.some((binding) => acceptedResponses.has(responseKey(binding)))
  ) {
    accepted.delete(key);
    return undefined;
  }
  return acceptedResponses;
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
    // A client action may finish after the stream closes and the same open
    // request is decoded from conversation detail. Its object identity changes.
    (left.request.kind === "client-result"
      ? right.request.kind === "client-result" && left.request.prompt === right.request.prompt
      : left.request === right.request) &&
    left.status === right.status
  );
}

function indexBindings(bindings: readonly InteractionPresentationBinding[]) {
  const index = new Map<string, InteractionPresentationBinding[]>();
  for (const binding of bindings) {
    if (!validBinding(binding)) continue;
    const key = displayKey(binding.assistantMessageId, binding.toolCallId);
    index.set(key, [...(index.get(key) ?? []), binding]);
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
  const presentation = useMemo(
    () => ({
      pendingResponses: new Set<string>(),
      pendingDisplays: new Set<string>(),
      accepted: new Map<string, Set<string>>(),
    }),
    [conversationId],
  );
  const [revision, render] = useState(0);
  bindingIndexRef.current = bindingIndex;
  submitPortRef.current = submitInteractionResponse;

  const bindingsFor = useCallback((assistantMessageId: string, toolCallId: string) => {
    return bindingIndexRef.current.get(displayKey(assistantMessageId, toolCallId)) ?? EMPTY_BINDINGS;
  }, []);

  const responseStateFor = useCallback(
    (
      assistantMessageId: string,
      toolCallId: string,
      binding?: InteractionPresentationBinding,
    ): InteractionResponsePresentationState => {
      const key = displayKey(assistantMessageId, toolCallId);
      if (binding) {
        const response = responseKey(binding);
        if (presentation.accepted.get(key)?.has(response)) return "accepted";
        return presentation.pendingResponses.has(response) ? "submitting" : "idle";
      }
      const current = bindingIndexRef.current.get(key) ?? EMPTY_BINDINGS;
      if (acceptedResponseFor(presentation.accepted, key, current)) return "accepted";
      return presentation.pendingDisplays.has(key) ? "submitting" : "idle";
    },
    [presentation],
  );

  const canSubmit = useCallback(
    (binding: InteractionPresentationBinding) => {
      const display = displayKey(binding.assistantMessageId, binding.toolCallId);
      const current = bindingIndexRef.current.get(display) ?? EMPTY_BINDINGS;
      const key = responseKey(binding);
      return (
        conversationRef.current === conversationId &&
        submitPortRef.current !== undefined &&
        current.some((candidate) => sameBinding(candidate, binding)) &&
        !presentation.pendingResponses.has(key) &&
        !presentation.accepted.get(display)?.has(key)
      );
    },
    [conversationId, presentation],
  );

  const submitBound = useCallback(
    async (binding: InteractionPresentationBinding, value: InteractionResponseValue) => {
      const port = submitPortRef.current;
      if (!port || !validBinding(binding) || !canSubmit(binding)) return false;
      const key = responseKey(binding);
      const display = displayKey(binding.assistantMessageId, binding.toolCallId);
      if (presentation.pendingResponses.has(key)) return false;
      presentation.pendingResponses.add(key);
      presentation.pendingDisplays.add(display);
      render((revision) => revision + 1);
      try {
        const result = await port({
          sourceSessionId: binding.sourceSessionId,
          interactionId: binding.interactionId,
          subjectRevision: binding.subjectRevision,
          idempotencyKey: binding.idempotencyKey,
          value,
        });
        const accepted = result !== false;
        if (accepted) {
          const responses = presentation.accepted.get(display) ?? new Set<string>();
          responses.add(key);
          presentation.accepted.set(display, responses);
        }
        return accepted;
      } finally {
        presentation.pendingResponses.delete(key);
        presentation.pendingDisplays.delete(display);
        render((revision) => revision + 1);
      }
    },
    [canSubmit, presentation],
  );

  const submit = useCallback(
    (binding: InteractionPresentationBinding, value: InteractionResponseValue) => submitBound(binding, value),
    [submitBound],
  );
  return useMemo(
    () => ({ bindings, bindingsFor, responseStateFor, canSubmit, submit }),
    [bindingIndex, bindingsFor, responseStateFor, canSubmit, revision, submit],
  );
}
