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
    notice: z
      .strictObject({ code: z.string().min(1), level: z.enum(["warning", "error"]), message: z.string().min(1) })
      .optional(),
    startedAt: z.iso.datetime({ offset: true }).optional(),
    completedAt: z.iso.datetime({ offset: true }).optional(),
    durationMs: z.number().int().nonnegative().optional(),
    finishReason: z.string().optional(),
    usage: usageSchema.optional(),
    historyRevision: z.number().int().nonnegative().optional(),
    fork: z
      .object({
        conversationId: z.union([z.string().min(1).max(32), z.uuid()]),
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
    } else if (!value.fork && !(value.notice && Object.keys(value).length === 1)) {
      context.addIssue({ code: "custom", message: "metadata must describe a run, notice or fork provenance" });
    }
  });

const planStepSchema = z.strictObject({
  step: z.string(),
  status: z.enum(["pending", "in_progress", "completed"]),
  deliverable: z.enum(["artifact", "image", "video"]).nullish(),
});

export const updatePlanArgs = z.strictObject({
  explanation: z.string().nullish(),
  plan: z.array(planStepSchema),
});

// A stored terminal step can be cancelled. The model cannot cancel a Turn
// by submitting that status as the input to update_plan.
export const planSnapshotSchema = updatePlanArgs.extend({
  plan: z.array(planStepSchema.extend({ status: planStepSchema.shape.status.or(z.literal("cancelled")) })),
});

// Projection selects these public fields from terminal tool results. The wire
// part rejects any additional tool-specific or host-private properties.
export const publishedWorkspaceFileSchema = z.object({
  file_id: z.string().length(32),
  filename: z.string().min(1).max(255),
  title: z.string().min(1).max(255),
  media_type: z.string().min(1).max(255),
  etag: z.string().regex(/^"[a-f0-9]{32}"$/),
  updated: z.boolean(),
  workspace_path: z.string().min(1).max(4096),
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
      attempt: z.number().int().min(1).max(5),
      maxAttempts: z.literal(5),
      reason: z.enum(["dns", "timeout", "connection_reset", "incomplete_stream", "provider_unavailable"]),
    })
    .strict(),
  "session-settings": z
    .object({
      providerId: z.string().min(1).max(32),
      reasoningEffort: z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max"]),
      authorizationMode: z.enum(["ask-for-approval", "risk-based-approval", "full-access"]),
      settingsRevision: z.string().min(1).max(40),
      effectiveAt: z.enum(["next-step", "current-step"]),
    })
    .strict(),
  "interaction-binding": z
    .object({
      sourceSessionId: z.string().min(1).max(200),
      assistantMessageId: z.string().min(1).max(32),
      toolCallId: z.string().min(1).max(200),
      // Runtime Interaction identities are namespaced digests (for example,
      // `interaction_${sha256}`), not database entity IDs. Preserve the
      // complete durable identity across the stream instead of truncating it
      // to the 32-character product-ID envelope.
      interactionId: z.string().min(1).max(200),
      subjectRevision: z.number().int().nonnegative(),
      idempotencyKey: z.string().min(1).max(200),
      status: z.enum(["open", "settled"]),
      request: z
        .object({
          kind: z.enum([
            "approval",
            "network-approval",
            "permission-grant",
            "question",
            "client-result",
            "sign-in",
            "budget",
          ]),
          prompt: z.string(),
          proposedExecPolicyAmendment: z
            .object({ command: z.array(z.string().min(1)).min(1) })
            .strict()
            .optional(),
          title: z.string().optional(),
          options: z
            .array(
              z
                .object({
                  id: z.string(),
                  label: z.string(),
                  description: z.string().optional(),
                  style: z.enum(["primary", "danger", "default"]).optional(),
                })
                .strict(),
            )
            .optional(),
          allowFreeform: z.boolean().optional(),
          display: z.enum(["confirmation", "select", "text"]).optional(),
          initialOptionId: z.string().optional(),
          link: z.object({ url: z.string(), label: z.string().optional() }).strict().optional(),
          signIn: z
            .object({
              name: z.string(),
              displayName: z.string().optional(),
              url: z.string().optional(),
              userCode: z.string().optional(),
              expiresAt: z.string().optional(),
              instructions: z.string().optional(),
              callbackUrl: z.string().optional(),
              grant: z.string().optional(),
              principal: z
                .object({ type: z.string(), id: z.string().optional(), issuer: z.string().optional() })
                .strict()
                .optional(),
              waitsOn: z.string().optional(),
            })
            .strict()
            .optional(),
          networkTarget: z
            .object({
              attemptId: z.string(),
              environmentId: z.string(),
              host: z.string(),
              port: z.number().int().min(1).max(65535),
              protocol: z.enum(["http", "https"]),
            })
            .strict()
            .optional(),
        })
        .strict(),
      approvalOptions: z
        .object({
          acceptOptionId: z.string().min(1).max(100),
          declineOptionId: z.string().min(1).max(100),
          sessionOptionId: z.string().min(1).max(100).optional(),
        })
        .strict()
        .optional(),
    })
    .strict(),
  "skill-activation": z.object({ name: z.string().min(1).max(120) }).strict(),
  // A local deletion replaces the same SDK part, so replay cannot revive an old path.
  file: publishedWorkspaceFileSchema.extend({ deleted: z.literal(true).optional() }).strict(),
};

export type ChatMessageMetadata = z.infer<typeof chatMessageMetadataSchema>;
export type ChatUIDataTypes = { [K in keyof typeof chatDataPartSchemas]: z.infer<(typeof chatDataPartSchemas)[K]> };
