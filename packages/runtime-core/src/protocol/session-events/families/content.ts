import { z } from "zod";

import { conforming, envelopeOf, id, jsonObject, jsonValue } from "../common.js";
import type { Envelope, JsonObject, JsonValue } from "../envelope.js";
import { isObject } from "../json.js";

const contentKinds = ["text", "reasoning", "file", "reasoning-file", "source", "custom"] as const;
export type ContentKind = (typeof contentKinds)[number];
const contentPhases = ["narration", "reply"] as const;
export type ContentPhase = (typeof contentPhases)[number];

/** The payload of `content.completed`: a content part's whole value, such as reply text, reasoning, a result, or a file. */
export interface ContentCompletedData {
  readonly partId: string;
  /** The model run that wrote the part. Absent when its turn wrote it, which `scope.turnId` names. */
  readonly modelRunId?: string;
  /** Position among every content and Call part in the owning ModelRun response. */
  readonly ordinal?: number;
  readonly kind: ContentKind;
  /** The part's whole value: text for text and reasoning, JSON for a result, a file's metadata. */
  readonly value: JsonValue;
  readonly phase: ContentPhase;
  /** A cancel stopped the part; its value is what streamed. */
  readonly interrupted?: true;
  readonly mediaType?: string;
  /** Frozen serializable provider metadata needed to replay this part exactly. */
  readonly providerOptions?: JsonObject;
}

/** The fact recording a finished content part. */
export type ContentCompleted = Envelope<"content.completed", ContentCompletedData>;
/** Any fact in the `content` family. */
export type ContentFact = ContentCompleted;

export const contentSchemas = {
  "content.completed": envelopeOf(
    "content.completed",
    conforming<ContentCompletedData>()(
      z
        .strictObject({
          interrupted: z.literal(true).optional(),
          kind: z.enum(contentKinds),
          mediaType: z.string().optional(),
          partId: id,
          phase: z.enum(contentPhases),
          ordinal: z.number().int().nonnegative().optional(),
          providerOptions: jsonObject.optional(),
          modelRunId: id.optional(),
          value: jsonValue,
        })
        .refine((part) => {
          if (part.kind === "text" || part.kind === "reasoning") return typeof part.value === "string";
          const value = part.value;
          if (!isObject(value) || value.type !== part.kind) return false;
          if (part.kind === "file" || part.kind === "reasoning-file")
            return typeof value.url === "string" && typeof value.mediaType === "string";
          return part.kind !== "custom" || (typeof value.kind === "string" && value.kind.includes("."));
        }, "Content must carry its declared SDK part"),
    ),
  ),
};
