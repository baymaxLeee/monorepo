import type {
  Cause,
  ErrorInfo,
  JsonValue,
  JsonObject,
  Principal,
  Usage,
  UserPart,
  ValueReference,
} from "#protocol/session-events/envelope.js";
import type { AttemptOutcome, FrozenExecutionPlan } from "#protocol/session-events/families/attempt.js";
import type {
  CallOutcome,
  Capability,
  CapabilityKind,
  CallOwner,
  ClearedBy,
  ModelToolOutput,
} from "#protocol/session-events/families/call.js";
import type { ChildOpenedData } from "#protocol/session-events/families/child.js";
import type { ContentKind, ContentPhase } from "#protocol/session-events/families/content.js";
import type { ContextKind, ContextOutcome } from "#protocol/session-events/families/context.js";
import type { DeliveryOutcome, DeliverySource, ImportedMessage } from "#protocol/session-events/families/delivery.js";
import type { EffectClass, EffectOutcome } from "#protocol/session-events/families/effect.js";
import type {
  InteractionOpenedData,
  InteractionOutcome,
  ReviewDecision,
} from "#protocol/session-events/families/interaction.js";
import type { ModelOutcome, ModelOwner } from "#protocol/session-events/families/model.js";
import type { ResponseOutcome, ResponseValue } from "#protocol/session-events/families/response.js";
import type { RuntimeIdentity, SessionOutcome } from "#protocol/session-events/families/session.js";
import type { TaskOutcome } from "#protocol/session-events/families/task.js";
import type { TurnOutcome } from "#protocol/session-events/families/turn.js";

import type { ModelRequestedData } from "../session-events/families/model.js";

/** Where and when a row's entity was introduced. */
export interface Introduced {
  /** The position of the line that introduced it. */
  readonly introducedAt: number;
  /** The fact's zero-based index inside that line. */
  readonly introducedIndex: number;
  /** The time of that line. */
  readonly startedAt: string;
}

/** When a row's entity ended, once it has. */
export interface Ended {
  /** The position of the line that ended it, comparable with `introducedAt`. */
  readonly closedAt?: number;
  /** The terminal fact's zero-based index inside that line. */
  readonly closedIndex?: number;
  /** The time of that line. */
  readonly endedAt?: string;
}

export interface SessionRow extends Ended {
  readonly title?: { readonly text: string; readonly turnId: string };
  readonly status: "new" | "open" | "ended";
  readonly startedAt?: string;
  readonly parent?: { readonly sessionId: string; readonly callId: string };
  readonly runtime?: RuntimeIdentity;
  readonly outcome?: SessionOutcome;
  readonly cause?: Cause;
  readonly error?: ErrorInfo;
  readonly turnCount: number;
  readonly latestTurnId?: string;
}

export interface DeliveryRow extends Introduced, Ended {
  readonly deliveryId: string;
  readonly principal?: Principal;
  readonly source?: DeliverySource;
  readonly status: "admitted" | "consumed" | "settled";
  /** The turn that consumed it, or the turn its settlement points at. */
  readonly turnId?: string;
  /** The position of the line that consumed it. */
  readonly consumedAt?: number;
  /** The consuming fact's zero-based index inside that line. */
  readonly consumedIndex?: number;
  /** Imported conversation carried by the consuming delivery, before its new parts. */
  readonly history?: readonly ImportedMessage[];
  readonly parts?: readonly UserPart[];
  readonly outcome?: DeliveryOutcome;
  readonly reason?: string;
}

export interface TurnRow extends Introduced, Ended {
  readonly turnId: string;
  readonly cause: Cause;
  readonly follows: string | null;
  readonly status: "running" | "settled";
  readonly modelRunCount?: number;
  readonly reply?: readonly string[];
  readonly outcome?: TurnOutcome;
  readonly error?: ErrorInfo;
  readonly endedBy?: Cause;
}

export interface ModelRunRow extends Introduced, Ended {
  readonly continuation?: ModelRequestedData["continuation"];
  readonly modelRunId: string;
  readonly owner: ModelOwner;
  readonly settingsRevision: number;
  readonly status: "requested" | "running" | "settled";
  readonly ordinal?: number;
  readonly modelId?: string;
  readonly attempt?: number;
  readonly outcome?: ModelOutcome;
  readonly finishReason?: string;
  readonly generationId?: string;
  readonly error?: ErrorInfo;
  readonly usage?: Usage;
}

export interface ContentPartRow extends Introduced {
  readonly partId: string;
  readonly modelRunId?: string;
  readonly turnId?: string;
  readonly ordinal?: number;
  readonly kind: ContentKind;
  readonly phase: ContentPhase;
  readonly value?: JsonValue;
  readonly valueRef?: ValueReference;
  readonly interrupted?: true;
  readonly mediaType?: string;
  readonly fallbackText?: string;
  readonly providerOptions?: JsonObject;
}

export interface CallRow extends Introduced, Ended {
  readonly callId: string;
  readonly owner: CallOwner;
  readonly capability: Capability;
  readonly input?: JsonValue;
  readonly inputRef?: ValueReference;
  readonly inputSchemaInput?: JsonValue;
  readonly inputDigest: string;
  readonly catalogRevision: string;
  readonly executionOwner: "runtime" | "client" | "provider";
  readonly ordinal: number;
  readonly providerOptions?: JsonObject;
  readonly inputError?: ErrorInfo;
  readonly status: "requested" | "running" | "settled";
  readonly clearedBy?: ClearedBy;
  readonly taskId?: string;
  readonly outcome?: CallOutcome;
  readonly terminalAttemptId?: string;
  readonly output?: JsonValue;
  readonly outputRef?: ValueReference;
  readonly modelOutput?: ModelToolOutput;
  readonly modelOutputRef?: ValueReference;
  readonly resultProviderOptions?: JsonObject;
  readonly outputOf?: { readonly callId: string };
  readonly error?: ErrorInfo;
  readonly reason?: string;
  readonly cause?: Cause;
  readonly label?: string;
  readonly usage?: Usage;
}

export interface AttemptRow extends Introduced, Ended {
  readonly attemptId: string;
  readonly callId: string;
  readonly ordinal: number;
  readonly turnAttemptEpoch: number;
  readonly actionDigest: string;
  readonly authorityDigest: string;
  readonly policyRevision: string;
  readonly clearanceInteractionId?: string;
  readonly sandboxProfile: string;
  readonly workspaceGeneration: string;
  readonly plan: FrozenExecutionPlan;
  readonly status: "prepared" | "running" | "settled";
  readonly outcome?: AttemptOutcome;
  readonly output?: JsonValue;
  readonly outputRef?: ValueReference;
  readonly error?: ErrorInfo;
  readonly violation?: JsonValue;
  readonly requiredAuthorityDigest?: string;
}

export interface EffectRow extends Introduced, Ended {
  readonly effectId: string;
  readonly callId: string;
  readonly attemptId: string;
  readonly operationId: string;
  readonly effectClass: EffectClass;
  readonly inputDigest: string;
  readonly status: "claimed" | "dispatched" | "settled";
  readonly hostExecutionId?: string;
  readonly hostIncarnation?: string;
  readonly hostCapabilityDigest?: string;
  readonly dispatchedAt?: string;
  readonly dispatchedPosition?: number;
  readonly dispatchedIndex?: number;
  readonly outcome?: EffectOutcome;
  readonly result?: JsonValue;
  readonly error?: ErrorInfo;
  readonly externalRef?: string;
}

export interface PermissionGrantRow extends Introduced, Ended {
  readonly grantId: string;
  readonly sourceCallId: string;
  readonly scope: "turn" | "session";
  readonly authority: JsonValue;
  readonly authorityDigest: string;
  readonly policyRevision: string;
  readonly status: "active" | "revoked";
  readonly expiresAt?: string;
  readonly reason?: string;
}

export interface ApprovalGrantRow extends Introduced, Ended {
  readonly grantId: string;
  readonly sourceInteractionId: string;
  readonly sourceResponseId: string;
  readonly cacheKey: JsonValue;
  readonly cacheKeyDigest: string;
  readonly policyRevision: string;
  readonly expiresAt?: string;
  readonly status: "active" | "revoked";
  readonly reason?: string;
}

export interface TaskRow extends Introduced, Ended {
  readonly taskId: string;
  readonly startedBy: { readonly callId: string };
  readonly kind: string;
  readonly name: string;
  /** `idle` means the latest assignment settled while the durable task actor remains addressable. */
  readonly status: "running" | "idle" | "ended";
  readonly outcome?: TaskOutcome;
  readonly reason?: string;
  readonly error?: ErrorInfo;
}

export interface InteractionRow extends Introduced, Ended {
  readonly interactionId: string;
  readonly subject: InteractionOpenedData["subject"];
  readonly subjectRevision: number;
  readonly request: InteractionOpenedData["request"];
  readonly approvalBinding?: InteractionOpenedData["approvalBinding"];
  readonly approvalPlan?: InteractionOpenedData["approvalPlan"];
  readonly permissionBinding?: InteractionOpenedData["permissionBinding"];
  readonly expiresAt?: string;
  readonly origin?: InteractionOpenedData["origin"];
  readonly audience?: InteractionOpenedData["audience"];
  readonly status: "open" | "settled";
  readonly outcome?: InteractionOutcome;
  readonly reason?: string;
  readonly cause?: Cause;
  readonly response?: { readonly [key: string]: JsonValue };
}

export interface ResponseRow extends Introduced, Ended {
  readonly responseId: string;
  readonly interactionId: string;
  readonly deliveryId: string;
  readonly subjectRevision: number;
  readonly idempotencyKey: string;
  readonly valueDigest: string;
  readonly value?: ResponseValue;
  readonly reviewDecision?: ReviewDecision;
  readonly status: "submitted" | "admitted" | "settled";
  readonly outcome?: ResponseOutcome;
  readonly reason?: string;
}

export interface ChildSessionRow extends Introduced, ChildOpenedData {
  readonly deliveries?: readonly { readonly deliveryId: string; readonly callId: string }[];
}

export interface ContextChangeRow extends Introduced, Ended {
  readonly changeId: string;
  readonly kind: ContextKind;
  readonly turnId?: string;
  readonly cause?: Cause;
  readonly trigger?: { readonly inputTokens: number };
  readonly status: "running" | "settled";
  readonly outcome?: ContextOutcome;
  readonly selects?: null | { readonly turnId: string };
  readonly error?: ErrorInfo;
}

export interface UsageTotals {
  readonly total: Usage;
  readonly byKind: { readonly [kind: string]: Usage };
}

type Table<TRow> = { readonly [id: string]: TRow };

export interface SessionView {
  readonly position: number;
  readonly session: SessionRow;
  readonly deliveries: Table<DeliveryRow>;
  readonly turns: Table<TurnRow>;
  readonly modelRuns: Table<ModelRunRow>;
  readonly contentParts: Table<ContentPartRow>;
  readonly calls: Table<CallRow>;
  readonly attempts: Table<AttemptRow>;
  readonly effects: Table<EffectRow>;
  readonly permissionGrants: Table<PermissionGrantRow>;
  readonly approvalGrants: Table<ApprovalGrantRow>;
  readonly tasks: Table<TaskRow>;
  readonly interactions: Table<InteractionRow>;
  readonly responses: Table<ResponseRow>;
  readonly childSessions: Table<ChildSessionRow>;
  readonly contextChanges: Table<ContextChangeRow>;
  readonly usage: UsageTotals;
  readonly selection?: null | { readonly turnId: string };
}

export interface SessionPreviews {
  readonly contentParts: Table<PartPreview>;
  readonly calls: Table<CallPreview>;
}

export interface PartPreview {
  readonly partId: string;
  readonly modelRunId?: string;
  readonly kind: string;
  readonly text: string;
}

export interface CallPreview {
  readonly callId: string;
  readonly modelRunId?: string;
  readonly name: string;
  readonly kind?: CapabilityKind;
  readonly input: string;
  readonly output?: JsonValue;
  readonly label?: string;
}
