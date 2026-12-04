import { z } from "zod";

import type { FactType, ProgressType } from "./catalog.js";
import { approvalSchemas } from "./families/approval.js";
import { attemptSchemas } from "./families/attempt.js";
import { callProgressSchemas, callSchemas } from "./families/call.js";
import { childSchemas } from "./families/child.js";
import { contentProgressSchemas, contentSchemas } from "./families/content.js";
import { contextSchemas } from "./families/context.js";
import { deliverySchemas } from "./families/delivery.js";
import { effectSchemas } from "./families/effect.js";
import { interactionSchemas } from "./families/interaction.js";
import { modelSchemas } from "./families/model.js";
import { permissionSchemas } from "./families/permission.js";
import { responseSchemas } from "./families/response.js";
import { sessionSchemas } from "./families/session.js";
import { taskSchemas } from "./families/task.js";
import { turnSchemas } from "./families/turn.js";
import { usageSchemas } from "./families/usage.js";

export const FACT_SCHEMAS = {
  ...sessionSchemas,
  ...deliverySchemas,
  ...turnSchemas,
  ...modelSchemas,
  ...contentSchemas,
  ...callSchemas,
  ...attemptSchemas,
  ...approvalSchemas,
  ...effectSchemas,
  ...permissionSchemas,
  ...taskSchemas,
  ...interactionSchemas,
  ...responseSchemas,
  ...childSchemas,
  ...contextSchemas,
  ...usageSchemas,
} satisfies { readonly [TType in FactType]: z.ZodType };

export const PROGRESS_SCHEMAS = {
  ...contentProgressSchemas,
  ...callProgressSchemas,
} satisfies { readonly [TType in ProgressType]: z.ZodType };

export function schemaViolation(record: unknown, kind: "fact" | "progress"): string | undefined {
  const type = record !== null && typeof record === "object" ? (record as { readonly type?: unknown }).type : undefined;
  if (typeof type !== "string") return `A ${kind} has no type.`;
  const schemas: Readonly<Record<string, z.ZodType>> = kind === "fact" ? FACT_SCHEMAS : PROGRESS_SCHEMAS;
  const schema = schemas[type];
  if (schema === undefined) return undefined;
  const parsed = schema.safeParse(record);
  return parsed.success ? undefined : `${type}: ${z.prettifyError(parsed.error)}`;
}
