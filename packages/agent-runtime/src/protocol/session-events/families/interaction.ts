import { z } from "zod";

import { INTERACTION_OUTCOMES } from "../catalog.js";
import { cause, conforming, envelopeOf, id, jsonValue, principal } from "../common.js";
import type { Cause, Envelope, JsonValue, Principal } from "../envelope.js";
import { frozenExecutionPlan, type FrozenExecutionPlan } from "./attempt.js";

/** What an interaction is about. */
export type InteractionSubject =
  | { readonly callId: string }
  | { readonly turnId: string }
  | { readonly taskId: string }
  | { readonly responseId: string };

const interactionKinds = [
  "approval",
  "network-approval",
  "permission-grant",
  "question",
  "client-result",
  "sign-in",
  "budget",
] as const;
export type InteractionKind = (typeof interactionKinds)[number];

export interface ApprovalBinding {
  readonly callId: string;
  readonly inputDigest: string;
  readonly authorityDigest: string;
  readonly policyRevision: string;
  readonly actionDigest: string;
}

/** The exact authority a permission-grant Interaction can create. */
export interface PermissionBinding {
  readonly authority: JsonValue;
  readonly authorityDigest: string;
  readonly policyRevision: string;
}

/** How a request suggests showing its choices. */
const interactionDisplays = ["confirmation", "select", "text"] as const;
export type InteractionDisplay = (typeof interactionDisplays)[number];

/** How an option suggests looking. */
const interactionOptionStyles = ["primary", "danger", "default"] as const;
export type InteractionOptionStyle = (typeof interactionOptionStyles)[number];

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
  readonly proposedExecPolicyAmendment?: { readonly command: readonly string[] };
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

/** The payload of `interaction.opened`: a person is asked something, such as an approval, question, or sign-in. */
export interface InteractionOpenedData {
  readonly interactionId: string;
  readonly subject: InteractionSubject;
  readonly subjectRevision: number;
  readonly request: InteractionRequest;
  readonly approvalBinding?: ApprovalBinding;
  readonly approvalPlan?: FrozenExecutionPlan;
  readonly permissionBinding?: PermissionBinding;
  readonly expiresAt?: string;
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
}

/** The fact that introduces an interaction. */
export type InteractionOpened = Envelope<"interaction.opened", InteractionOpenedData>;
/** The terminal fact of an interaction. */
export type InteractionSettled = Envelope<"interaction.settled", InteractionSettledData>;
/** Any fact in the `interaction` family. */
export type InteractionFact = InteractionOpened | InteractionSettled;

const subject = conforming<InteractionSubject>()(
  z.union([
    z.strictObject({ callId: id }),
    z.strictObject({ turnId: id }),
    z.strictObject({ taskId: id }),
    z.strictObject({ responseId: id }),
  ]),
);

export const interactionRequestSchema = conforming<InteractionRequest>()(
  z.strictObject({
    allowFreeform: z.boolean().optional(),
    display: z.enum(interactionDisplays).optional(),
    initialOptionId: z.string().optional(),
    kind: z.enum(interactionKinds),
    networkTarget: z
      .strictObject({
        attemptId: id,
        environmentId: id,
        host: z.string().min(1),
        port: z.number().int().min(1).max(65535),
        protocol: z.enum(["http", "https"]),
      })
      .optional(),
    link: z.strictObject({ label: z.string().optional(), url: z.string() }).optional(),
    options: z
      .array(
        z.strictObject({
          description: z.string().optional(),
          id: z.string(),
          label: z.string(),
          style: z.enum(interactionOptionStyles).optional(),
        }),
      )
      .optional(),
    prompt: z.string(),
    proposedExecPolicyAmendment: z.strictObject({ command: z.array(z.string().min(1)).min(1) }).optional(),
    signIn: z
      .strictObject({
        callbackUrl: z.string().optional(),
        displayName: z.string().optional(),
        expiresAt: z.string().optional(),
        grant: z.string().optional(),
        instructions: z.string().optional(),
        name: z.string(),
        principal: z
          .strictObject({ id: z.string().optional(), issuer: z.string().optional(), type: z.string() })
          .optional(),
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
      z.strictObject({
        audience: z.strictObject({ principals: z.array(principal) }).optional(),
        approvalBinding: z
          .strictObject({
            actionDigest: z.string().min(1),
            authorityDigest: z.string().min(1),
            callId: id,
            inputDigest: z.string().min(1),
            policyRevision: z.string().min(1),
          })
          .optional(),
        approvalPlan: frozenExecutionPlan.optional(),
        permissionBinding: z
          .strictObject({
            authority: jsonValue,
            authorityDigest: z.string().min(1),
            policyRevision: z.string().min(1),
          })
          .optional(),
        expiresAt: z.string().optional(),
        interactionId: id,
        request: interactionRequestSchema,
        subject,
        subjectRevision: z.number().int().nonnegative(),
      }),
    ),
  ),
  "interaction.settled": envelopeOf(
    "interaction.settled",
    conforming<InteractionSettledData>()(
      z.strictObject({
        cause: cause.optional(),
        interactionId: id,
        outcome: z.enum(INTERACTION_OUTCOMES),
        reason: z.string().optional(),
      }),
    ),
  ),
};
