import { z } from "zod";

import { cause, conforming, envelopeOf, id, jsonValue, known, principal } from "../common.js";
import type { Cause, Envelope, JsonValue, Principal } from "../envelope.js";

export type ReviewDecision =
  | { readonly type: "approved" }
  | { readonly type: "approved-for-session" }
  | { readonly type: "approved-execpolicy-amendment"; readonly amendment: JsonValue }
  | { readonly type: "approved-mcp-policy-amendment"; readonly amendment: JsonValue }
  | { readonly type: "network-policy-amendment"; readonly amendment: JsonValue }
  | { readonly type: "denied"; readonly rejection: string }
  | { readonly type: "timed-out" }
  | { readonly type: "abort" };

export const reviewDecisionSchema = conforming<ReviewDecision>()(
  z.discriminatedUnion("type", [
    z.object({ type: z.literal("approved") }),
    z.object({ type: z.literal("approved-for-session") }),
    z.object({ amendment: jsonValue, type: z.literal("approved-execpolicy-amendment") }),
    z.object({ amendment: jsonValue, type: z.literal("approved-mcp-policy-amendment") }),
    z.object({ amendment: jsonValue, type: z.literal("network-policy-amendment") }),
    z.object({ rejection: z.string(), type: z.literal("denied") }),
    z.object({ type: z.literal("timed-out") }),
    z.object({ type: z.literal("abort") }),
  ]),
);

/** What an interaction is about. */
export type InteractionSubject =
  | { readonly callId: string }
  | { readonly turnId: string }
  | { readonly taskId: string }
  | { readonly responseId: string };

/**
 * What kind of thing a person is asked. A newer runtime can add a kind: a reader shows one it doesn't
 * know from the common fields, so its switch keeps a default branch.
 */
export type InteractionKind =
  | "approval"
  | "network-approval"
  | "permission-grant"
  | "question"
  | "client-result"
  | "sign-in"
  | "budget";

export interface ApprovalBinding {
  readonly callId: string;
  readonly inputDigest: string;
  readonly authorityDigest: string;
  readonly policyRevision: string;
  readonly actionDigest: string;
}

/** The exact execution envelope reviewed by an approval. It is persisted so
 * recovery never rebuilds authority from mutable Host settings. */
export interface ApprovalExecutionPlan {
  readonly version: "codex-execution-plan-v3";
  readonly sessionId: string;
  readonly turnId: string;
  readonly modelRunId: string | null;
  readonly callId: string;
  readonly tool: { readonly name: string; readonly catalogRevision: string };
  readonly inputDigest: string;
  readonly action: JsonValue;
  readonly actionDigest: string;
  readonly authority: JsonValue;
  readonly authorityDigest: string;
  readonly policyRevision: string;
  readonly sandboxProfile: string;
  readonly workspaceGeneration: string;
  readonly hostCapabilityDigest: string;
  readonly executionContractRevision: string;
  readonly effectClass: "read" | "write" | "destructive" | "unknown";
  readonly operationId: string;
  readonly authorizationMode: "ask-for-approval" | "risk-based-approval" | "full-access";
  readonly environment: JsonValue;
}

/** The exact authority a permission-grant Interaction can create. */
export interface PermissionBinding {
  readonly authority: JsonValue;
  readonly authorityDigest: string;
  readonly policyRevision: string;
}

/** How a request suggests showing its choices. A hint: a newer runtime can add one. */
export type InteractionDisplay = "confirmation" | "select" | "text";

/** How an option suggests looking. A hint: a newer runtime can add one. */
export type InteractionOptionStyle = "primary" | "danger" | "default";

/** One choice a person can pick to answer an interaction. */
export interface InteractionOption {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly style?: InteractionOptionStyle;
}

/**
 * What a person is asked. Every request renders from the common fields, so a reader that doesn't
 * know a kind can still show it and answer through options, free text, or the link.
 */
export interface InteractionRequest {
  readonly kind: InteractionKind;
  readonly networkTarget?: {
    readonly attemptId: string;
    readonly environmentId: string;
    readonly host: string;
    readonly port: number;
    readonly protocol: "http" | "https";
  };
  readonly prompt: string;
  readonly title?: string;
  readonly options?: readonly InteractionOption[];
  readonly allowFreeform?: boolean;
  readonly display?: InteractionDisplay;
  /**
   * The `id` of the option to preselect when `display` is `"select"`. It must match one of
   * `options`. Other displays ignore it, and so do channels that can't preselect an option.
   */
  readonly initialOptionId?: string;
  readonly link?: { readonly url: string; readonly label?: string };
  /** A sign-in's challenge. */
  readonly signIn?: SignInChallenge;
}

/** What a sign-in asks the person to do, visible to the same readers as today. */
export interface SignInChallenge {
  /** The connection or tool that needs the sign-in. */
  readonly name: string;
  readonly displayName?: string;
  readonly url?: string;
  readonly userCode?: string;
  readonly expiresAt?: string;
  readonly instructions?: string;
  readonly callbackUrl?: string;
  /** The credential the sign-in grants, shared by every connection or tool that uses it. */
  readonly grant?: string;
  /**
   * The connection principal the sign-in is for, without its attributes. `type` is open:
   * `"user"`, which has an `id`, and `"app"` today.
   */
  readonly principal?: { readonly type: string; readonly id?: string; readonly issuer?: string };
  /**
   * The open sign-in for the same grant and principal that the person already has a card for.
   * This attempt completes with that one's answer, so channels show it no card of its own.
   */
  readonly waitsOn?: string;
}

/** Where a relayed request was asked: the child session's request, and the call it asks about. */
export interface InteractionOrigin {
  readonly sessionId: string;
  readonly interactionId: string;
  /**
   * The asker's call, when it asks about one, such as the tool a child wants approved. This
   * session's tables hold only the call that delegated to the child.
   */
  readonly call?: { readonly callId: string; readonly name: string; readonly input?: JsonValue };
}

/** The payload of `interaction.opened`: a person is asked something, such as an approval, question, or sign-in. */
export interface InteractionOpenedData {
  readonly interactionId: string;
  readonly subject: InteractionSubject;
  readonly subjectRevision: number;
  readonly request: InteractionRequest;
  readonly approvalBinding?: ApprovalBinding;
  readonly approvalPlan?: ApprovalExecutionPlan;
  readonly permissionBinding?: PermissionBinding;
  readonly expiresAt?: string;
  /** The child session's request this one relays. */
  readonly origin?: InteractionOrigin;
  /** Who the request is for, such as the principal that started a sign-in. */
  readonly audience?: { readonly principals: readonly Principal[] };
}

/** How an interaction ended, as recorded on `interaction.settled`. */
export type InteractionOutcome =
  | "accepted"
  | "declined"
  | "invalid"
  | "failed"
  | "withdrawn"
  | "interrupted"
  | "abandoned"
  | "expired";

/** The payload of `interaction.settled`: an interaction ends, with its outcome and what decided it. */
export interface InteractionSettledData {
  readonly interactionId: string;
  readonly outcome: InteractionOutcome;
  /** Open, such as `superseded-by-message` for a withdrawal. */
  readonly reason?: string;
  /** The response that decided it, or what else settled it. */
  readonly cause?: Cause;
  /** Kind-specific detail of the outcome, such as the chosen option. */
  readonly response?: { readonly [key: string]: JsonValue };
}

/** The fact that introduces an interaction. */
export type InteractionOpened = Envelope<"interaction.opened", InteractionOpenedData>;
/** The terminal fact of an interaction. */
export type InteractionSettled = Envelope<"interaction.settled", InteractionSettledData>;
/** Any fact in the `interaction` family. */
export type InteractionFact = InteractionOpened | InteractionSettled;

const subject = conforming<InteractionSubject>()(
  z.union([z.object({ callId: id }), z.object({ turnId: id }), z.object({ taskId: id }), z.object({ responseId: id })]),
);

export const interactionRequestSchema = conforming<InteractionRequest>()(
  z.object({
    allowFreeform: z.boolean().optional(),
    display: known<InteractionDisplay>().optional(),
    initialOptionId: z.string().optional(),
    kind: known<InteractionKind>(),
    networkTarget: z
      .object({
        attemptId: id,
        environmentId: id,
        host: z.string().min(1),
        port: z.number().int().min(1).max(65535),
        protocol: z.enum(["http", "https"]),
      })
      .optional(),
    link: z.object({ label: z.string().optional(), url: z.string() }).optional(),
    options: z
      .array(
        z.object({
          description: z.string().optional(),
          id: z.string(),
          label: z.string(),
          style: known<InteractionOptionStyle>().optional(),
        }),
      )
      .optional(),
    prompt: z.string(),
    signIn: z
      .object({
        callbackUrl: z.string().optional(),
        displayName: z.string().optional(),
        expiresAt: z.string().optional(),
        grant: z.string().optional(),
        instructions: z.string().optional(),
        name: z.string(),
        principal: z.object({ id: z.string().optional(), issuer: z.string().optional(), type: z.string() }).optional(),
        url: z.string().optional(),
        userCode: z.string().optional(),
        waitsOn: z.string().optional(),
      })
      .optional(),
    title: z.string().optional(),
  }),
);

export const interactionSchemas = {
  "interaction.opened": envelopeOf(
    "interaction.opened",
    conforming<InteractionOpenedData>()(
      z.object({
        audience: z.object({ principals: z.array(principal) }).optional(),
        approvalBinding: z
          .object({
            actionDigest: z.string().min(1),
            authorityDigest: z.string().min(1),
            callId: id,
            inputDigest: z.string().min(1),
            policyRevision: z.string().min(1),
          })
          .optional(),
        approvalPlan: z
          .object({
            version: z.literal("codex-execution-plan-v3"),
            sessionId: id,
            turnId: id,
            modelRunId: id.nullable(),
            callId: id,
            tool: z.object({ catalogRevision: z.string().min(1), name: z.string().min(1) }),
            inputDigest: z.string().min(1),
            action: jsonValue,
            actionDigest: z.string().min(1),
            authority: jsonValue,
            authorityDigest: z.string().min(1),
            policyRevision: z.string().min(1),
            sandboxProfile: z.string().min(1),
            workspaceGeneration: z.string().min(1),
            hostCapabilityDigest: z.string().min(1),
            effectClass: z.enum(["read", "write", "destructive", "unknown"]),
            operationId: z.string().min(1),
            authorizationMode: z.enum(["ask-for-approval", "risk-based-approval", "full-access"]),
            environment: jsonValue,
            executionContractRevision: z.string().min(1),
          })
          .optional(),
        permissionBinding: z
          .object({
            authority: jsonValue,
            authorityDigest: z.string().min(1),
            policyRevision: z.string().min(1),
          })
          .optional(),
        expiresAt: z.string().optional(),
        interactionId: id,
        origin: z
          .object({
            call: z.object({ callId: id, input: jsonValue.optional(), name: z.string() }).optional(),
            interactionId: id,
            sessionId: id,
          })
          .optional(),
        request: interactionRequestSchema,
        subject,
        subjectRevision: z.number().int().nonnegative(),
      }),
    ),
  ),
  "interaction.settled": envelopeOf(
    "interaction.settled",
    conforming<InteractionSettledData>()(
      z.object({
        cause: cause.optional(),
        interactionId: id,
        outcome: known<InteractionOutcome>(),
        reason: z.string().optional(),
        response: z.record(z.string(), jsonValue).optional(),
      }),
    ),
  ),
};
