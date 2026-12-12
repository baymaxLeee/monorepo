import { z } from "zod";

import type { FactType } from "./catalog.js";
import type { Fact } from "./facts.js";
import { approvalSchemas } from "./families/approval.js";
import { attemptSchemas } from "./families/attempt.js";
import { callSchemas } from "./families/call.js";
import { childSchemas } from "./families/child.js";
import { contentSchemas } from "./families/content.js";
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

export function schemaViolation(record: Fact): string | undefined {
  const parsed = FACT_SCHEMAS[record.type].safeParse(record);
  return parsed.success ? undefined : `${record.type}: ${z.prettifyError(parsed.error)}`;
}
