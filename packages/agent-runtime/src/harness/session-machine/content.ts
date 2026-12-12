import type { ValueReference } from "#protocol/session-events/envelope.js";
import type { FactOf } from "#protocol/session-events/facts.js";

import { toJsonObject, toJsonValue } from "../call-facts.js";
import { fact } from "../facts.js";
import type { Commit } from "../types.js";
import { commitOf } from "./commit.js";

export interface RuntimeRecordedContent {
  readonly partId: string;
  readonly kind: string;
  readonly phase: string;
  readonly value?: unknown;
  readonly valueRef?: ValueReference;
  readonly mediaType?: string;
  readonly fallbackText?: string;
  readonly interrupted?: true;
  readonly ordinal?: number;
  readonly providerOptions?: unknown;
}

export function completeParts(
  parts: readonly FactOf<"content.completed">["data"][],
  scope?: { readonly turnId: string },
): Commit {
  return commitOf(
    parts.map((part) =>
      scope === undefined ? fact("content.completed", part) : { ...fact("content.completed", part), scope },
    ),
  );
}

export function completeModelPart(modelRunId: string, content: RuntimeRecordedContent): Commit {
  if (content.ordinal === undefined) throw new Error("ModelRun content has no response ordinal");
  return completeParts([
    {
      ...content,
      modelRunId,
      ordinal: content.ordinal,
      providerOptions: toJsonObject(content.providerOptions),
      value: content.value === undefined ? undefined : toJsonValue(content.value),
    },
  ]);
}
