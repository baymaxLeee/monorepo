import { z } from "zod";

import type { LocalUserMessagePart } from "../contracts/bridge.generated";

export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_FILE_PARTS = 8;
const MAX_MESSAGE_PARTS = MAX_FILE_PARTS * 2 + 1;
// Message ids address either an admitted delivery or its projected assistant Turn.
export const messageReference = z.string().min(1).max(128);
export const delegatedTaskStreamRequest = z.strictObject({
  id: z.uuid(),
  taskId: z.string().min(1).max(128),
  parentSessionId: z.string().min(1).max(128).optional(),
});
export const delegatedTaskStreamSubscription = z.uuid();
export const messageTargetRequest = z.strictObject({ id: z.uuid(), target: messageReference });
export const interactionResponseRequest = z.strictObject({
  id: z.uuid(),
  command: z.strictObject({
    sourceSessionId: z.string().min(1).max(512),
    interactionId: z.string().min(1).max(512),
    subjectRevision: z.number().int().nonnegative(),
    idempotencyKey: z.string().min(1).max(512),
    value: z.strictObject({
      optionId: z.string().optional(),
      text: z.string().optional(),
      data: z.json().optional(),
    }),
  }),
});
export const historyRequest = z.strictObject({
  id: z.uuid(),
  expectedLeaf: messageReference,
  clientCapabilities: z.strictObject({ uiAgent: z.literal("ui-sdk").optional() }).optional(),
  action: z.discriminatedUnion("type", [
    z.strictObject({
      type: z.literal("edit"),
      target: messageReference,
      parts: z.unknown().transform(parseLocalUserMessageParts),
    }),
    z.strictObject({ type: z.literal("regenerate"), target: messageReference }),
    z.strictObject({ type: z.literal("select"), target: messageReference }),
  ]),
});
const MAX_TEXT_LENGTH = 64_000;
const MAX_FILE_REF_LENGTH = 4096;

const partSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("text"), text: z.string().min(1).max(MAX_TEXT_LENGTH) }),
  z.strictObject({
    type: z.literal("file"),
    mediaType: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .regex(/^[\w.+-]+\/[\w.+-]+$/),
    filename: z.string().min(1).max(1024).optional(),
    ref: z.string().min(1).max(MAX_FILE_REF_LENGTH),
  }),
]);

function validateFileReference(part: Extract<LocalUserMessagePart, { type: "file" }>) {
  if (/^[a-z][a-z\d+.-]*:/iu.test(part.ref) || /[\u0000-\u001f\u007f]/u.test(part.ref)) {
    throw new Error("本地附件文件引用无效");
  }
}

export function parseLocalUserMessageParts(value: unknown): LocalUserMessagePart[] {
  const parts = z.array(partSchema).min(1).max(MAX_MESSAGE_PARTS).parse(value) as LocalUserMessagePart[];
  const files = parts.filter((part) => part.type === "file");
  if (files.length > MAX_FILE_PARTS) throw new Error("本地消息最多添加 8 个附件");
  const textLength = parts.reduce((length, part) => length + (part.type === "text" ? part.text.length : 0), 0);
  if (textLength > MAX_TEXT_LENGTH) throw new Error("本地消息正文不能超过 64000 个字符");
  for (const file of files) validateFileReference(file);
  return parts;
}
