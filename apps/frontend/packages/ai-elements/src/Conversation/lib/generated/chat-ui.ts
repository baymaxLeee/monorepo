// Generated from schemas/streaming/chat-ui.ts by just sync. Do not edit.
import { z } from "zod";

const usageSchema = z.object({
  inputTokens: z.number().int().nonnegative().nullable(),
  outputTokens: z.number().int().nonnegative().nullable(),
  cachedInputTokens: z.number().int().nonnegative().nullable(),
  reasoningTokens: z.number().int().nonnegative().nullable(),
  totalTokens: z.number().int().nonnegative().nullable(),
});

export const chatMessageMetadataSchema = z
  .object({
    runId: z.string().min(1).max(32).optional(),
    providerId: z.string().max(32).optional(),
    model: z.string().max(200).optional(),
    responseId: z.string().nullable().optional(),
    parentResponseId: z.string().nullable().optional(),
    status: z.enum(["streaming", "completed", "failed", "cancelled"]).optional(),
    startedAt: z.iso.datetime({ offset: true }).optional(),
    completedAt: z.iso.datetime({ offset: true }).optional(),
    durationMs: z.number().int().nonnegative().optional(),
    finishReason: z.string().optional(),
    usage: usageSchema.optional(),
    historyRevision: z.number().int().nonnegative().optional(),
    fork: z
      .object({
        conversationId: z.string().min(1).max(32),
        messageId: z.string().min(1).max(32),
        turnId: z.string().min(1).max(32).optional(),
        providerId: z.string().max(32).optional(),
        model: z.string().max(200).optional(),
      })
      .optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.runId) {
      for (const key of ["providerId", "model", "status", "historyRevision"] as const) {
        if (value[key] === undefined) {
          context.addIssue({ code: "custom", path: [key], message: `${key} is required for run metadata` });
        }
      }
    } else if (!value.fork) {
      context.addIssue({ code: "custom", message: "metadata must describe a run or fork provenance" });
    }
  });

export const chatDataPartSchemas = {
  "conversation-title": z.object({ title: z.string().trim().min(1).max(200) }).strict(),
  "context-compaction": z
    .object({
      state: z.enum(["started", "completed"]),
      phase: z.enum(["history", "step"]),
    })
    .strict(),
  "context-usage": z
    .object({
      contextWindow: z.number().int().positive().nullable(),
      autoCompactAt: z.number().int().positive().nullable(),
      usedTokens: z.number().int().nonnegative(),
      estimated: z.boolean(),
      compacted: z.boolean(),
      categories: z.array(
        z
          .object({
            id: z.enum(["system", "tools", "rules", "skills", "mcp", "memory", "conversation"]),
            tokens: z.number().int().nonnegative(),
          })
          .strict(),
      ),
    })
    .strict(),
  "model-retry": z
    .object({
      state: z.enum(["retrying", "recovered", "failed"]),
      attempt: z.number().int().min(1).max(3),
      maxAttempts: z.literal(3),
      reason: z.enum(["dns", "timeout", "connection_reset", "incomplete_stream", "provider_unavailable"]),
    })
    .strict(),
  "thread-settings": z
    .object({
      providerId: z.string().min(1).max(32),
      reasoningEffort: z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max"]),
      approvalPolicy: z.enum(["never", "on-request", "unless-trusted", "granular"]),
      permissionProfile: z.enum([":read-only", ":workspace", ":danger-full-access"]),
      settingsRevision: z.string().min(1).max(40),
      effectiveAt: z.enum(["next-step", "current-step"]),
    })
    .strict(),
  "skill-activation": z.object({ name: z.string().min(1).max(120) }).strict(),
  file: z
    .object({
      file_id: z.string().length(32),
      filename: z.string().min(1).max(255),
      title: z.string().min(1).max(255),
      media_type: z.string().min(1).max(255),
      etag: z.string().regex(/^"[a-f0-9]{32}"$/),
      updated: z.boolean(),
      workspace_path: z.string().min(1).max(4096).optional(),
    })
    .strict(),
};

export type ChatMessageMetadata = z.infer<typeof chatMessageMetadataSchema>;
export type ChatUIDataTypes = { [K in keyof typeof chatDataPartSchemas]: z.infer<(typeof chatDataPartSchemas)[K]> };
