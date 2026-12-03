// Adapted from Vercel Eve f96304c724dc; modified for Project Monorepo.
import { z } from "zod";

import { conforming, envelopeOf, id, jsonObject, jsonValue, valueReference } from "../common.js";
import type { Envelope, JsonObject, JsonValue, ValueReference } from "../envelope.js";

/** Wire parts use `kind`: `type` names the event. Authoring and UI parts use `type`. */
/** A content part's kind. Open: `text`, `reasoning`, `result`, and `file` today. */
export type ContentKind = "text" | "reasoning" | "result" | "file" | (string & {});

/** Whether a part narrates work the turn continues with, or replies. Open; unknown reads as narration. */
export type ContentPhase = "narration" | "reply" | (string & {});

/** A preview of a part's value. The first record for a part announces it with its kind. */
export interface ContentDeltaData {
  readonly partId: string;
  /** On the announcing record only. */
  readonly kind?: ContentKind;
  readonly delta: string;
}

/** The payload of `content.completed`: a content part's whole value, such as reply text, reasoning, a result, or a file. */
export interface ContentCompletedData {
  readonly partId: string;
  /** The model run that wrote the part. Absent when its turn wrote it, which `scope.turnId` names. */
  readonly modelRunId?: string;
  /** Position among every content and Call part in the owning ModelRun response. */
  readonly ordinal?: number;
  readonly kind: ContentKind;
  /** The part's whole value: text for text and reasoning, JSON for a result, a file's metadata. */
  readonly value?: JsonValue;
  readonly valueRef?: ValueReference;
  readonly phase: ContentPhase;
  /** A cancel stopped the part; its value is what streamed. */
  readonly interrupted?: true;
  /** For kinds a reader doesn't know. */
  readonly mediaType?: string;
  readonly fallbackText?: string;
  /** Frozen serializable provider metadata needed to replay this part exactly. */
  readonly providerOptions?: JsonObject;
}

/** A progress record previewing part of a content part's value as it streams. */
export type ContentDelta = Envelope<"content.delta", ContentDeltaData>;
/** The fact recording a finished content part. */
export type ContentCompleted = Envelope<"content.completed", ContentCompletedData>;
/** Any fact in the `content` family. */
export type ContentFact = ContentCompleted;
/** Any progress record in the `content` family. */
export type ContentProgress = ContentDelta;

export const contentSchemas = {
  "content.completed": envelopeOf(
    "content.completed",
    conforming<ContentCompletedData>()(
      z.object({
        fallbackText: z.string().optional(),
        interrupted: z.literal(true).optional(),
        kind: z.string(),
        mediaType: z.string().optional(),
        partId: id,
        phase: z.string(),
        ordinal: z.number().int().nonnegative().optional(),
        providerOptions: jsonObject.optional(),
        modelRunId: id.optional(),
        value: jsonValue.optional(),
        valueRef: valueReference.optional(),
      }),
    ),
  ),
};

export const contentProgressSchemas = {
  "content.delta": envelopeOf(
    "content.delta",
    conforming<ContentDeltaData>()(z.object({ delta: z.string(), kind: z.string().optional(), partId: id })),
  ),
};
