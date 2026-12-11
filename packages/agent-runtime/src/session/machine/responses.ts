import { canonicalDigest } from "#protocol/canonical.js";
import type { DeliveryAdmittedData } from "#protocol/session-events/families/delivery.js";
import type { InteractionRequest, ReviewDecision } from "#protocol/session-events/families/interaction.js";
import { approvedGrantScope } from "#protocol/session-events/families/permission.js";
import type { ResponseValue } from "#protocol/session-events/families/response.js";
import { responderInAudience } from "#protocol/session-projection/selectors.js";
import type { SessionView } from "#protocol/session-projection/tables.js";

import { approvalCacheKey, approvalCacheKeyDigest } from "./clearance.js";
import { fact, transition, type Transition } from "./commit.js";
import { grantPermission } from "./permissions.js";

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
}

export const APPROVAL_ACCEPT_OPTION_ID = "accept";
export const APPROVAL_DECLINE_OPTION_ID = "decline";
export const APPROVAL_SESSION_OPTION_ID = "approve-for-session";
export const APPROVAL_RULE_OPTION_ID = "approve-execpolicy-amendment";

/**
 * The one host-neutral approval request shape. Hosts supply only the prompt;
 * option identity and disposition remain shared Runtime protocol.
 */
export function canonicalApprovalRequest(
  prompt: string,
  reuse: "once" | "session" | NonNullable<InteractionRequest["proposedExecPolicyAmendment"]> = "session",
): InteractionRequest {
  const options: NonNullable<InteractionRequest["options"]>[number][] = [
    { id: APPROVAL_ACCEPT_OPTION_ID, label: "Allow", style: "primary" },
  ];
  if (reuse === "session") {
    options.push({ id: APPROVAL_SESSION_OPTION_ID, label: "Allow for session", style: "default" });
  } else if (typeof reuse === "object") {
    options.push({
      id: APPROVAL_RULE_OPTION_ID,
      label: "允许类似命令",
      description: "匹配此命令前缀的操作可由本会话中的主、子 Agent 复用。",
      style: "default",
    });
  }
  options.push({ id: APPROVAL_DECLINE_OPTION_ID, label: "Deny", style: "default" });
  return {
    kind: "approval",
    prompt,
    display: "confirmation",
    ...(typeof reuse === "object" ? { proposedExecPolicyAmendment: reuse } : {}),
    options,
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
  if (
    interaction.request.kind !== "approval" &&
    interaction.request.kind !== "network-approval" &&
    interaction.request.kind !== "permission-grant"
  ) {
    return "accepted";
  }
  const optionId = input.value?.optionId;
  const available = new Set(interaction.request.options?.map((option) => option.id) ?? []);
  if (!available.has(APPROVAL_ACCEPT_OPTION_ID) || !available.has(APPROVAL_DECLINE_OPTION_ID)) {
    throw new Error("approval interaction does not expose the canonical accept and decline options");
  }
  if (optionId === APPROVAL_ACCEPT_OPTION_ID) return "accepted";
  if (
    optionId === APPROVAL_RULE_OPTION_ID &&
    available.has(optionId) &&
    interaction.request.kind === "approval" &&
    interaction.request.proposedExecPolicyAmendment &&
    interaction.approvalPlan?.tool.name === "bash"
  )
    return "accepted";
  if (
    optionId === APPROVAL_SESSION_OPTION_ID &&
    available.has(optionId) &&
    (interaction.request.kind === "approval" || interaction.request.kind === "network-approval")
  )
    return "accepted";
  if (optionId === APPROVAL_DECLINE_OPTION_ID) return "declined";
  throw new Error("approval response must select the canonical accept or decline option");
}

function approvalReviewDecision(view: SessionView, input: InteractionResponseCommand): ReviewDecision | undefined {
  const interaction = view.interactions[input.interactionId];
  if (interaction?.request.kind !== "approval") return undefined;
  if (input.value?.optionId === APPROVAL_ACCEPT_OPTION_ID) return { type: "approved" };
  if (input.value?.optionId === APPROVAL_SESSION_OPTION_ID) return { type: "approved-for-session" };
  if (input.value?.optionId === APPROVAL_RULE_OPTION_ID && interaction.request.proposedExecPolicyAmendment)
    return {
      type: "approved-execpolicy-amendment",
      amendment: { command: [...interaction.request.proposedExecPolicyAmendment.command] },
    };
  if (input.value?.optionId === APPROVAL_DECLINE_OPTION_ID)
    return { type: "denied", rejection: interaction.request.prompt };
  return undefined;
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
    if (
      canonicalDigest(view.deliveries[existing.deliveryId]?.principal ?? null) !==
        canonicalDigest(input.delivery.principal ?? null) ||
      existing.valueDigest !== valueDigest ||
      existing.subjectRevision !== input.subjectRevision
    ) {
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
    reviewDecision: approvalReviewDecision(view, input),
  });
  const stale = interaction.status !== "open" || interaction.subjectRevision !== input.subjectRevision;
  const authorized = responderInAudience(interaction, input.delivery.principal);
  if (!authorized || stale) {
    return transition([
      fact("delivery.admitted", input.delivery),
      submitted,
      fact("response.settled", {
        outcome: authorized ? "stale" : "refused",
        reason: authorized
          ? "interaction is no longer open at the submitted subject revision"
          : "responder is outside the frozen audience",
        responseId: input.responseId,
      }),
      fact("delivery.settled", {
        deliveryId: input.deliveryId,
        outcome: authorized ? "ignored" : "refused",
      }),
    ]);
  }
  const decision = interactionResponseDecision(view, input);
  const reviewDecision = approvalReviewDecision(view, input);
  const permission = interaction.request.kind === "permission-grant" ? interaction.permissionBinding : undefined;
  const scope = approvedGrantScope(input.value?.data);
  if (permission && decision === "accepted" && !scope) throw new Error("Invalid permission grant scope");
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
    ...(reviewDecision?.type === "approved-for-session" &&
    interaction.approvalBinding !== undefined &&
    interaction.approvalPlan !== undefined
      ? [
          (() => {
            const cacheKeyDigest = approvalCacheKeyDigest({
              actionDigest: interaction.approvalBinding.actionDigest,
              authorityDigest: interaction.approvalBinding.authorityDigest,
              toolName: view.calls[interaction.approvalBinding.callId]?.capability.name,
            });
            return fact("approval.granted", {
              grantId: `approval_${canonicalDigest({
                cacheKeyDigest,
                policyRevision: interaction.approvalBinding.policyRevision,
                responseId: input.responseId,
              })}`,
              sourceInteractionId: interaction.interactionId,
              sourceResponseId: input.responseId,
              cacheKey: approvalCacheKey({
                actionDigest: interaction.approvalBinding.actionDigest,
                authorityDigest: interaction.approvalBinding.authorityDigest,
                toolName: view.calls[interaction.approvalBinding.callId]?.capability.name ?? "unknown",
              }),
              cacheKeyDigest,
              policyRevision: interaction.approvalBinding.policyRevision,
              expiresAt: interaction.expiresAt,
            });
          })(),
        ]
      : []),
    fact("interaction.settled", {
      cause: { responseId: input.responseId },
      interactionId: input.interactionId,
      outcome: decision,
      response:
        input.value === undefined
          ? undefined
          : Object.fromEntries(
              Object.entries(input.value).filter(
                (entry): entry is [string, Exclude<(typeof entry)[1], undefined>] => entry[1] !== undefined,
              ),
            ),
    }),
    ...(decision === "declined" && interaction.request.kind === "approval" && "callId" in interaction.subject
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
      outcome: decision === "accepted" ? "applied" : "refused",
      responseId: input.responseId,
    }),
    ...(decision === "accepted" && permission !== undefined && scope !== undefined && permissionCallId !== undefined
      ? grantPermission(
          { ...permission, scope, sourceCallId: permissionCallId, expiresAt: interaction.expiresAt },
          { responseId: input.responseId },
        )
      : []),
    ...(decision === "declined" && permissionCallId !== undefined
      ? [
          fact("call.settled", {
            callId: permissionCallId,
            cause: { responseId: input.responseId },
            modelOutput: {
              type: "execution-denied" as const,
              reason: "The user declined the permission request. No permissions were granted.",
            },
            outcome: "rejected" as const,
            reason: "permission-grant-declined",
          }),
        ]
      : []),
    fact("delivery.settled", {
      deliveryId: input.deliveryId,
      outcome: decision === "accepted" ? "applied" : "refused",
    }),
  ]);
}
