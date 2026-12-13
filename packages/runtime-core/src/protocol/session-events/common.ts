import { z } from "zod";

import type {
  Cause,
  ErrorInfo,
  JsonObject,
  JsonValue,
  Principal,
  Scope,
  Usage,
  UserPart,
  ValueReference,
} from "./envelope.js";

export function conforming<T>() {
  return <TSchema extends z.ZodType>(
    schema: TSchema &
      ([z.output<TSchema>] extends [T]
        ? [T] extends [DeepReadonly<z.output<TSchema>>]
          ? [Exclude<KeysOf<T>, KeysOf<z.output<TSchema>>>] extends [never]
            ? [Exclude<KeysOf<z.output<TSchema>>, KeysOf<T>>] extends [never]
              ? unknown
              : { readonly missingFromType: Exclude<KeysOf<z.output<TSchema>>, KeysOf<T>> }
            : { readonly missingFromSchema: Exclude<KeysOf<T>, KeysOf<z.output<TSchema>>> }
          : { readonly schemaRejectsSome: T }
        : { readonly schemaDoesNotParseTo: T }),
  ): TSchema => schema;
}

type KeysOf<T> = T extends unknown ? keyof T : never;

type DeepReadonly<T> = T extends readonly (infer U)[]
  ? readonly DeepReadonly<U>[]
  : T extends object
    ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
    : T;

export const id = z.string().min(1);

export const jsonValue: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([z.null(), z.boolean(), z.number(), z.string(), z.array(jsonValue), z.record(z.string(), jsonValue)]),
);

export const jsonObject: z.ZodType<JsonObject> = z.record(z.string(), jsonValue);

export const scope = conforming<Scope>()(
  z.strictObject({
    changeId: id.optional(),
    modelRunId: id.optional(),
    taskId: id.optional(),
    turnId: id.optional(),
  }),
);

export const cause = conforming<Cause>()(
  z.union([
    z.strictObject({ deliveryId: id }),
    z.strictObject({ turnId: id }),
    z.strictObject({ taskId: id }),
    z.strictObject({ callId: id }),
    z.strictObject({ interactionId: id }),
    z.strictObject({ responseId: id }),
    z.strictObject({ changeId: id }),
    z.strictObject({ policy: z.string() }),
    z.strictObject({ hook: z.string() }),
  ]),
);

export const principal = conforming<Principal>()(
  z.strictObject({ id, issuer: z.string().optional(), type: z.string() }),
);

export const errorInfo = conforming<ErrorInfo>()(
  z.strictObject({
    code: z.string(),
    name: z.string().optional(),
    hint: z.string().optional(),
    id: z.string().optional(),
    message: z.string(),
  }),
);

const count = z.number().int().nonnegative();

export const usage = conforming<Usage>()(
  z.strictObject({
    cacheReadTokens: count,
    cacheWriteTokens: count,
    reasoningTokens: count.optional(),
    costUsd: z.number().finite().nonnegative().optional(),
    inputTokens: count,
    outputTokens: count,
  }),
);

export const valueReference = conforming<ValueReference>()(
  z.strictObject({
    mediaType: z.string().optional(),
    preview: z.string().optional(),
    ref: z.string().optional(),
    size: count.optional(),
    withheld: z.literal(true).optional(),
  }),
);

export const userPart = conforming<UserPart>()(
  z.union([
    z.strictObject({ kind: z.literal("text"), text: z.string() }),
    z.strictObject({
      filename: z.string().optional(),
      kind: z.literal("file"),
      mediaType: z.string(),
      ref: z.string().optional(),
      size: count.optional(),
      unavailable: z.literal(true).optional(),
      url: z.string().optional(),
    }),
  ]),
);

export function envelopeOf<TType extends string>(type: TType, data: z.ZodType) {
  return z.strictObject({ data, scope: scope.optional(), type: z.literal(type) });
}
