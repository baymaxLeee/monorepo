import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";

import { createInteractionResponse, getSessionContext } from "../../../application/agent/index.js";
import { cancelRun } from "../../../application/agent/runs/lease.js";
import type { ToolCatalog } from "../../../application/agent/tools/catalog.js";
import { editableFileByteLimit } from "../../../application/file-edit-limits.js";
import { completeSessionAttachment, prepareSessionAttachment } from "../../../application/session-attachments.js";
import { forkSession } from "../../../application/session-fork.js";
import {
  authorizeFileDelivery,
  createSession,
  deleteSession,
  getSession,
  getSessionHistory,
  getFeedbackTarget,
  getSessionFile,
  selectSessionHistory,
  updateSessionAuthorizationMode,
  updateSessionFileContent,
  updateSessionModel,
} from "../../../application/session-runtime.js";
import { updateTurnSettings } from "../../../application/turn-settings.js";
import { completeAttachmentSchema, prepareAttachmentSchema } from "../attachment-schemas.js";

const reasoningEffortSchema = z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
const authorizationModeSchema = z.enum(["ask-for-approval", "risk-based-approval", "full-access"]);

const createSchema = z
  .object({
    request_id: z.string().min(8).max(64),
    provider_id: z.string().trim().min(1).max(32),
    model: z.string().trim().min(1).max(128),
    reasoning_effort: reasoningEffortSchema.optional().nullable(),
    authorization_mode: authorizationModeSchema.optional().nullable(),
  })
  .strict();

const updateModelSchema = z
  .object({
    provider_id: z.string().min(1).max(32),
    model: z.string().min(1).max(128),
    reasoning_effort: reasoningEffortSchema,
  })
  .strict();

const updateAuthorizationModeSchema = z.object({ authorization_mode: authorizationModeSchema }).strict();

const updateTurnSettingsSchema = z
  .object({
    attempt_epoch: z.string().regex(/^[1-9]\d*$/),
    provider_id: z.string().min(1).max(32).optional(),
    model: z.string().min(1).max(128).optional(),
    reasoning_effort: reasoningEffortSchema.optional(),
    authorization_mode: authorizationModeSchema.optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).some((key) => key !== "attempt_epoch"), "settings patch is empty")
  .refine(
    (value) => (value.provider_id === undefined) === (value.model === undefined),
    "provider_id and model must be updated together",
  );

const selectHistorySchema = z
  .object({
    leaf_message_id: z.string().min(1).max(32),
    expected_revision: z.number().int().nonnegative(),
  })
  .strict();

const updateFileContentSchema = z
  .object({
    content: z.string(),
    expected_etag: z.string().regex(/^"[a-f0-9]{32}"$/),
    operation_id: z.string().min(1).max(80),
  })
  .strict();

const interactionResponseSchema = z
  .object({
    subject_revision: z.number().int().nonnegative(),
    idempotency_key: z.string().min(1).max(256),
    value: z
      .object({
        optionId: z.string().min(1).optional(),
        text: z.string().optional(),
        data: z.json().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export function createSessionsRoutes(dependencies: { toolCatalog: ToolCatalog }) {
  const sessionsRoutes = new Hono();

  sessionsRoutes.post("/", zValidator("json", createSchema), async (c) =>
    c.json(await createSession(c.req.valid("json")), 201),
  );

  sessionsRoutes.get("/:sessionId", async (c) => c.json(await getSession(c.req.param("sessionId"))));

  sessionsRoutes.post(
    "/:sessionId/interactions/:interactionId/responses",
    zValidator("json", interactionResponseSchema),
    async (c) => {
      const principalId = c.req.header("X-Authenticated-User-ID");
      if (!principalId) return c.json({ code: "unauthorized", message: "authenticated responder is required" }, 401);
      const body = c.req.valid("json");
      return c.json(
        await createInteractionResponse(
          c.req.param("sessionId"),
          {
            interactionId: c.req.param("interactionId"),
            subjectRevision: body.subject_revision,
            idempotencyKey: body.idempotency_key,
            ...(body.value === undefined ? {} : { value: body.value }),
          },
          { principalId, channel: "chat" },
          dependencies.toolCatalog,
        ),
        202,
      );
    },
  );

  sessionsRoutes.patch("/:sessionId/model", zValidator("json", updateModelSchema), async (c) => {
    const sessionId = c.req.param("sessionId");
    const body = c.req.valid("json");
    return c.json(
      await updateSessionModel(sessionId, {
        providerId: body.provider_id,
        model: body.model,
        reasoningEffort: body.reasoning_effort,
      }),
    );
  });

  sessionsRoutes.patch(
    "/:sessionId/authorization-mode",
    zValidator("json", updateAuthorizationModeSchema),
    async (c) => {
      const sessionId = c.req.param("sessionId");
      const body = c.req.valid("json");
      return c.json(await updateSessionAuthorizationMode(sessionId, body.authorization_mode));
    },
  );

  sessionsRoutes.patch(
    "/:sessionId/turns/:turnId/settings",
    zValidator("json", updateTurnSettingsSchema),
    async (c) => {
      const body = c.req.valid("json");
      const result = await updateTurnSettings({
        sessionId: c.req.param("sessionId"),
        turnId: c.req.param("turnId"),
        attemptEpoch: BigInt(body.attempt_epoch),
        patch:
          body.provider_id !== undefined
            ? {
                providerId: body.provider_id,
                model: body.model!,
                ...(body.reasoning_effort !== undefined ? { reasoningEffort: body.reasoning_effort } : {}),
                ...(body.authorization_mode !== undefined ? { authorizationMode: body.authorization_mode } : {}),
              }
            : {
                ...(body.reasoning_effort !== undefined ? { reasoningEffort: body.reasoning_effort } : {}),
                ...(body.authorization_mode !== undefined ? { authorizationMode: body.authorization_mode } : {}),
              },
      });
      return c.json(
        result.status === "applied"
          ? { status: result.status, settings_revision: result.settings.revision.toString() }
          : result,
      );
    },
  );

  sessionsRoutes.get("/:sessionId/messages/:messageId/feedback-target", async (c) =>
    c.json(await getFeedbackTarget(c.req.param("sessionId"), c.req.param("messageId"))),
  );

  sessionsRoutes.get(
    "/:sessionId/history",
    zValidator("query", z.object({ cursor: z.string().min(1).max(32) })),
    async (c) => c.json(await getSessionHistory(c.req.param("sessionId"), c.req.valid("query").cursor)),
  );

  sessionsRoutes.post("/:sessionId/history/select", zValidator("json", selectHistorySchema), async (c) =>
    c.json(await selectSessionHistory(c.req.param("sessionId"), c.req.valid("json"))),
  );

  sessionsRoutes.get("/:sessionId/context", async (c) => c.json(await getSessionContext(c.req.param("sessionId"))));

  sessionsRoutes.post("/:sessionId/attachments/prepare", zValidator("json", prepareAttachmentSchema), async (c) =>
    c.json(await prepareSessionAttachment(c.req.param("sessionId"), c.req.valid("json"))),
  );

  sessionsRoutes.post("/:sessionId/attachments/complete", zValidator("json", completeAttachmentSchema), async (c) =>
    c.json(await completeSessionAttachment(c.req.param("sessionId"), c.req.valid("json"))),
  );

  sessionsRoutes.get("/:sessionId/files/:fileId", async (c) => {
    const file = await getSessionFile(c.req.param("sessionId"), c.req.param("fileId"));
    c.header("ETag", file.etag);
    c.header("Cache-Control", "no-store");
    return c.json(file);
  });

  sessionsRoutes.patch(
    "/:sessionId/files/:fileId/content",
    async (c, next) => bodyLimit({ maxSize: editableFileByteLimit() * 6 + 1024 })(c, next),
    zValidator("json", updateFileContentSchema),
    async (c) => {
      const body = c.req.valid("json");
      const file = await updateSessionFileContent(c.req.param("sessionId"), c.req.param("fileId"), {
        content: body.content,
        expectedEtag: body.expected_etag,
        operationId: body.operation_id,
        signal: c.req.raw.signal,
      });
      c.header("ETag", file.etag);
      c.header("Cache-Control", "no-store");
      return c.json(file);
    },
  );

  const deliveryQuery = z.object({
    max_dim: z.coerce.number().int().min(1).max(4096).optional(),
    revision_id: z.string().optional(),
  });

  sessionsRoutes.post("/:sessionId/files/:fileId/delivery", zValidator("query", deliveryQuery), async (c) =>
    c.json(
      await authorizeFileDelivery(
        c.req.param("sessionId"),
        c.req.param("fileId"),
        c.req.valid("query").revision_id,
        c.req.valid("query").max_dim,
      ),
    ),
  );

  sessionsRoutes.get("/:sessionId/files/:fileId/content", async (c) => {
    const capability = await authorizeFileDelivery(c.req.param("sessionId"), c.req.param("fileId"));
    c.header("Cache-Control", "no-store");
    return c.redirect(capability.url, 307);
  });

  sessionsRoutes.post(
    "/:sessionId/forks",
    zValidator("json", z.object({ message_id: z.string().min(1).max(32) }).strict()),
    async (c) => c.json(await forkSession(c.req.param("sessionId"), c.req.valid("json").message_id), 201),
  );

  sessionsRoutes.delete("/:sessionId", async (c) => {
    await deleteSession(c.req.param("sessionId"), async (id, turnId) => {
      await cancelRun(id, turnId);
    });
    return c.body(null, 204);
  });

  return sessionsRoutes;
}
