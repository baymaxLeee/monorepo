import { canonicalDigest } from "#protocol/canonical.js";
import type { DeliveryAdmittedData } from "#protocol/session-events/families/delivery.js";
import type { InteractionRequest } from "#protocol/session-events/families/interaction.js";
import type { ResponseValue } from "#protocol/session-events/families/response.js";
import type { SessionView } from "#protocol/session-projection/tables.js";

import { fact, transition, type Transition } from "./commit.js";

export interface InteractionResponseCommand {
  readonly interactionId: string;
  readonly subjectRevision: number;
  readonly idempotencyKey: string;
  readonly value?: ResponseValue;
}

export interface InteractionResponseIdentity {
  readonly responseId: string;
  readonly deliveryId: string;
}

export interface InteractionResponseBinding {
  readonly interactionId: string;
  readonly subjectRevision: number;
  readonly idempotencyKey: string;
}

export interface AdmittedInteractionResponseCommand extends InteractionResponseCommand, InteractionResponseIdentity {
  readonly delivery: DeliveryAdmittedData;
  readonly decision: "accepted" | "declined";
}

export const APPROVAL_ACCEPT_OPTION_ID = "accept";
export const APPROVAL_DECLINE_OPTION_ID = "decline";

/**
 * The one host-neutral approval request shape. Hosts supply only the prompt;
 * option identity and disposition remain shared Runtime protocol.
 */
export function canonicalApprovalRequest(prompt: string): InteractionRequest {
  return {
    kind: "approval",
    prompt,
    display: "confirmation",
    options: [
      { id: APPROVAL_ACCEPT_OPTION_ID, label: "Allow", style: "primary" },
      { id: APPROVAL_DECLINE_OPTION_ID, label: "Deny", style: "default" },
    ],
  };
}

export function canonicalPermissionGrantRequest(prompt: string): InteractionRequest {
  return { ...canonicalApprovalRequest(prompt), kind: "permission-grant" };
}

/** Stable command binding published by every host for one Interaction revision. */
export function interactionResponseBinding(
  sessionId: string,
  interaction: Pick<InteractionResponseCommand, "interactionId" | "subjectRevision">,
): InteractionResponseBinding {
  return {
    ...interaction,
    idempotencyKey: canonicalDigest({
      interactionId: interaction.interactionId,
      purpose: "interaction-response",
      sessionId,
      subjectRevision: interaction.subjectRevision,
    }),
  };
}

/**
 * Resolve the semantic outcome from the committed Interaction request and the
 * submitted value. Hosts must not maintain their own approval decision state.
 */
export function interactionResponseDecision(
  view: SessionView,
  input: InteractionResponseCommand,
): "accepted" | "declined" {
  const interaction = view.interactions[input.interactionId];
  if (interaction === undefined) {
    throw new Error(`interaction ${input.interactionId} does not exist`);
  }
  if (interaction.request.kind !== "approval" && interaction.request.kind !== "permission-grant") {
    return "accepted";
  }
  const optionId = input.value?.optionId;
  const available = new Set(interaction.request.options?.map((option) => option.id) ?? []);
  if (!available.has(APPROVAL_ACCEPT_OPTION_ID) || !available.has(APPROVAL_DECLINE_OPTION_ID)) {
    throw new Error("approval interaction does not expose the canonical accept and decline options");
  }
  if (optionId === APPROVAL_ACCEPT_OPTION_ID) return "accepted";
  if (optionId === APPROVAL_DECLINE_OPTION_ID) return "declined";
  throw new Error("approval response must select the canonical accept or decline option");
}

/**
 * Admit a person's delivery, record its structured response, and settle the
 * Interaction in one commit. The response is never encoded as an assistant
 * UIMessage continuation and no host may maintain a parallel approval state.
 */
export function admitAndSettleResponse(
  view: SessionView,
  input: AdmittedInteractionResponseCommand,
): Transition | { readonly replayOf: string } {
  if (input.delivery.deliveryId !== input.deliveryId) {
    throw new Error("response delivery identity does not match its admission");
  }
  const valueDigest = canonicalDigest(input.value ?? null);
  const existing = Object.values(view.responses).find(
    (response) => response.interactionId === input.interactionId && response.idempotencyKey === input.idempotencyKey,
  );
  if (existing !== undefined) {
    if (existing.valueDigest !== valueDigest || existing.subjectRevision !== input.subjectRevision) {
      throw new Error("idempotency key was reused with a different interaction response");
    }
    return { replayOf: existing.responseId };
  }
  if (view.deliveries[input.deliveryId] !== undefined) {
    throw new Error(`delivery ${input.deliveryId} already exists`);
  }
  const interaction = view.interactions[input.interactionId];
  if (interaction === undefined) {
    throw new Error(`interaction ${input.interactionId} does not exist`);
  }
  const submitted = fact("response.submitted", {
    deliveryId: input.deliveryId,
    idempotencyKey: input.idempotencyKey,
    interactionId: input.interactionId,
    responseId: input.responseId,
    subjectRevision: input.subjectRevision,
    value: input.value,
    valueDigest,
  });
  const stale = interaction.status !== "open" || interaction.subjectRevision !== input.subjectRevision;
  if (stale) {
    return transition([
      fact("delivery.admitted", input.delivery),
      submitted,
      fact("response.settled", {
        outcome: "stale",
        reason: "interaction is no longer open at the submitted subject revision",
        responseId: input.responseId,
      }),
      fact("delivery.settled", {
        deliveryId: input.deliveryId,
        outcome: "ignored",
        reason: "interaction response is stale",
      }),
    ]);
  }
  const permission = interaction.request.kind === "permission-grant" ? interaction.permissionBinding : undefined;
  const permissionCallId =
    interaction.request.kind === "permission-grant" && "callId" in interaction.subject
      ? interaction.subject.callId
      : undefined;
  if (interaction.request.kind === "permission-grant") {
    const call = permissionCallId === undefined ? undefined : view.calls[permissionCallId];
    if (
      permission === undefined ||
      permission.authorityDigest !== canonicalDigest(permission.authority) ||
      call?.capability.name !== "request_permissions" ||
      call.status === "settled"
    ) {
      throw new Error("permission-grant Interaction does not own an executable request_permissions Call");
    }
  }
  return transition([
    fact("delivery.admitted", input.delivery),
    submitted,
    fact("response.admitted", { responseId: input.responseId }),
    fact("interaction.settled", {
      cause: { responseId: input.responseId },
      interactionId: input.interactionId,
      outcome: input.decision,
      response:
        input.value === undefined
          ? undefined
          : Object.fromEntries(
              Object.entries(input.value).filter(
                (entry): entry is [string, Exclude<(typeof entry)[1], undefined>] => entry[1] !== undefined,
              ),
            ),
    }),
    ...(input.decision === "declined" && interaction.request.kind === "approval" && "callId" in interaction.subject
      ? [
          fact("call.settled", {
            callId: interaction.subject.callId,
            cause: { responseId: input.responseId },
            modelOutput: {
              type: "execution-denied" as const,
              reason: interaction.reason ?? "The user declined this action.",
            },
            outcome: "rejected" as const,
            reason: "approval-declined",
          }),
        ]
      : []),
    fact("response.settled", {
      outcome: input.decision === "accepted" ? "applied" : "refused",
      responseId: input.responseId,
    }),
    ...(input.decision === "accepted" && permission !== undefined && permissionCallId !== undefined
      ? [
          fact("permission.granted", {
            authority: permission.authority,
            authorityDigest: permission.authorityDigest,
            expiresAt: interaction.expiresAt,
            grantId: `grant_${canonicalDigest({ interactionId: interaction.interactionId, responseId: input.responseId })}`,
            policyRevision: permission.policyRevision,
            scope: permission.scope,
            sourceInteractionId: interaction.interactionId,
          }),
          fact("call.settled", {
            callId: permissionCallId,
            cause: { responseId: input.responseId },
            outcome: "completed",
            output: { scope: permission.scope, permissions: permission.authority },
            modelOutput: {
              type: "json",
              value: { scope: permission.scope, permissions: permission.authority },
            },
          }),
        ]
      : []),
    ...(input.decision === "declined" && permissionCallId !== undefined
      ? [
          fact("call.settled", {
            callId: permissionCallId,
            cause: { responseId: input.responseId },
            modelOutput: {
              type: "execution-denied" as const,
              reason: interaction.request.prompt,
            },
            outcome: "rejected" as const,
            reason: "permission-grant-declined",
          }),
        ]
      : []),
    fact("delivery.settled", {
      deliveryId: input.deliveryId,
      outcome: input.decision === "accepted" ? "applied" : "refused",
    }),
  ]);
}

export function submitResponse(
  view: SessionView,
  input: InteractionResponseCommand & InteractionResponseIdentity,
): Transition | { readonly replayOf: string } {
  const interaction = view.interactions[input.interactionId];
  if (interaction === undefined) {
    throw new Error(`interaction ${input.interactionId} does not exist`);
  }
  if (view.deliveries[input.deliveryId] === undefined) {
    throw new Error(`delivery ${input.deliveryId} does not exist`);
  }
  const valueDigest = canonicalDigest(input.value ?? null);
  const existing = Object.values(view.responses).find(
    (response) => response.interactionId === input.interactionId && response.idempotencyKey === input.idempotencyKey,
  );
  if (existing !== undefined) {
    if (existing.valueDigest !== valueDigest || existing.subjectRevision !== input.subjectRevision) {
      throw new Error("idempotency key was reused with a different interaction response");
    }
    return { replayOf: existing.responseId };
  }
  return transition([
    fact("response.submitted", {
      ...input,
      valueDigest,
    }),
  ]);
}

export function settleResponse(view: SessionView, responseId: string, decision: "accepted" | "declined"): Transition {
  const response = view.responses[responseId];
  if (response === undefined || response.status !== "submitted") {
    throw new Error(`response ${responseId} is not submitted`);
  }
  const interaction = view.interactions[response.interactionId];
  if (
    interaction === undefined ||
    interaction.status !== "open" ||
    interaction.subjectRevision !== response.subjectRevision
  ) {
    return transition([
      fact("response.settled", {
        outcome: "stale",
        reason: "interaction is no longer open at the submitted subject revision",
        responseId,
      }),
    ]);
  }
  return transition([
    fact("response.admitted", { responseId }),
    fact("interaction.settled", {
      cause: { responseId },
      interactionId: interaction.interactionId,
      outcome: decision,
      response:
        response.value === undefined
          ? undefined
          : Object.fromEntries(
              Object.entries(response.value).filter(
                (entry): entry is [string, Exclude<(typeof entry)[1], undefined>] => entry[1] !== undefined,
              ),
            ),
    }),
    fact("response.settled", {
      outcome: decision === "accepted" ? "applied" : "refused",
      responseId,
    }),
  ]);
}
