import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { defineHandler, defineMiddleware } from "hono/handler";
import { z } from "zod";

import type { Runs } from "../../../application/agent/runs/run.js";
import type { TurnHost } from "../../../application/agent/runs/turn-host.js";
import { editableFileByteLimit } from "../../../application/file-edit-limits.js";
import { isCanvasSession } from "../../../application/product.js";
import type { SessionAttachments } from "../../../application/session-attachments.js";
import type { Sessions } from "../../../application/session-runtime.js";
import { completeAttachmentSchema, prepareAttachmentSchema } from "../attachment-schemas.js";

const reasoningEffortSchema = z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
const authorizationModeSchema = z.enum(["ask-for-approval", "risk-based-approval", "full-access"]);
const sessionParamSchema = z.object({ sessionId: z.string().min(1) });
const interactionParamSchema = sessionParamSchema.extend({ interactionId: z.string().min(1) });
const messageParamSchema = sessionParamSchema.extend({ messageId: z.string().min(1) });
const fileParamSchema = sessionParamSchema.extend({ fileId: z.string().min(1) });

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
    source_session_id: z.string().min(1),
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

export function createSessionsRoutes(dependencies: {
  sessions: Sessions;
  runs: Runs;
  turnHost: TurnHost;
  attachments: SessionAttachments;
}) {
  const { createInteractionResponse, getSessionContext } = dependencies.runs;
  const { delegationRootSessionId } = dependencies.runs;
  const { cancelRun } = dependencies.runs;
  const { forkSession } = dependencies.sessions;
  const {
    authorizeFileDelivery,
    createSession,
    deleteSession,
    getSession,
    getSessionHistory,
    getSessionTitles,
    getFeedbackTarget,
    getSessionFileForPreview,
    selectSessionHistory,
    updateSessionAuthorizationMode,
    updateSessionFileContent,
    updateSessionModel,
  } = dependencies.sessions;

  const { completeSessionAttachment, prepareSessionAttachment } = dependencies.attachments;
  const sessionsRoutes = new Hono();

  sessionsRoutes.post(
    "/",
    defineHandler({ json: createSchema })(async (c, { json }) =>
      c.json(await createSession(json, c.req.header("X-Caller-Service") === "canvas" ? "canvas" : "chat"), 201),
    ),
  );

  sessionsRoutes.post(
    "/titles",
    defineHandler({ json: z.object({ ids: z.array(z.string().min(1)).min(1).max(100) }).strict() })(
      async (c, { json }) => c.json(await getSessionTitles(json.ids.filter((id) => !isCanvasSession(id)))),
    ),
  );

  sessionsRoutes.get(
    "/:sessionId",
    defineHandler({ param: sessionParamSchema })(async (c, { param }) => c.json(await getSession(param.sessionId))),
  );

  sessionsRoutes.post(
    "/:sessionId/interactions/:interactionId/responses",
    defineHandler({ param: interactionParamSchema, json: interactionResponseSchema })(
      async (c, { param, json: body }) => {
        const principalId = c.req.header("X-Authenticated-User-ID");
        if (!principalId) return c.json({ code: "unauthorized", message: "authenticated responder is required" }, 401);
        const rootSessionId = param.sessionId;
        if ((await delegationRootSessionId(body.source_session_id)) !== rootSessionId) {
          return c.json({ code: "not_found", message: "Interaction source is outside this Session tree" }, 404);
        }
        return c.json(
          await createInteractionResponse(
            body.source_session_id,
            {
              interactionId: param.interactionId,
              subjectRevision: body.subject_revision,
              idempotencyKey: body.idempotency_key,
              ...(body.value === undefined ? {} : { value: body.value }),
            },
            { principal: { type: "user", id: principalId }, channel: "chat" },
            dependencies.turnHost,
          ),
          202,
        );
      },
    ),
  );

  sessionsRoutes.patch(
    "/:sessionId/model",
    defineHandler({ param: sessionParamSchema, json: updateModelSchema })(async (c, { param, json }) =>
      c.json(
        await updateSessionModel(param.sessionId, {
          providerId: json.provider_id,
          model: json.model,
          reasoningEffort: json.reasoning_effort,
        }),
      ),
    ),
  );

  sessionsRoutes.patch(
    "/:sessionId/authorization-mode",
    defineHandler({ param: sessionParamSchema, json: updateAuthorizationModeSchema })(async (c, { param, json }) => {
      const { session, wake } = await updateSessionAuthorizationMode(param.sessionId, json.authorization_mode);
      if (wake)
        await dependencies.runs
          .wakeCloudSession(param.sessionId, dependencies.turnHost)
          .catch((err) =>
            dependencies.turnHost.logger.error(
              { err, sessionId: param.sessionId },
              "Session wake after settings change failed",
            ),
          );
      return c.json(session);
    }),
  );

  sessionsRoutes.get(
    "/:sessionId/messages/:messageId/feedback-target",
    defineHandler({ param: messageParamSchema })(async (c, { param }) =>
      c.json(await getFeedbackTarget(param.sessionId, param.messageId)),
    ),
  );

  sessionsRoutes.get(
    "/:sessionId/history",
    defineHandler({
      param: sessionParamSchema,
      query: z.object({ cursor: z.string().min(1).max(32) }),
    })(async (c, { param, query }) => c.json(await getSessionHistory(param.sessionId, query.cursor))),
  );

  sessionsRoutes.post(
    "/:sessionId/history/select",
    defineHandler({ param: sessionParamSchema, json: selectHistorySchema })(async (c, { param, json }) =>
      c.json(await selectSessionHistory(param.sessionId, json)),
    ),
  );

  sessionsRoutes.get(
    "/:sessionId/context",
    defineHandler({ param: sessionParamSchema })(async (c, { param }) =>
      c.json(await getSessionContext(param.sessionId)),
    ),
  );

  sessionsRoutes.post(
    "/:sessionId/attachments/prepare",
    defineHandler({ param: sessionParamSchema, json: prepareAttachmentSchema })(async (c, { param, json }) =>
      c.json(await prepareSessionAttachment(param.sessionId, json)),
    ),
  );

  sessionsRoutes.post(
    "/:sessionId/attachments/complete",
    defineHandler({ param: sessionParamSchema, json: completeAttachmentSchema })(async (c, { param, json }) =>
      c.json(await completeSessionAttachment(param.sessionId, json)),
    ),
  );

  sessionsRoutes.get(
    "/:sessionId/files/:fileId",
    defineHandler({ param: fileParamSchema })(async (c, { param }) => {
      const file = await getSessionFileForPreview(param.sessionId, param.fileId);
      c.header("ETag", file.etag);
      c.header("Cache-Control", "no-store");
      return c.json(file);
    }),
  );

  sessionsRoutes.patch(
    "/:sessionId/files/:fileId/content",
    defineMiddleware((c, next) => bodyLimit({ maxSize: editableFileByteLimit() * 6 + 1024 })(c, next)),
    defineHandler({ param: fileParamSchema, json: updateFileContentSchema })(async (c, { param, json }) => {
      const file = await updateSessionFileContent(param.sessionId, param.fileId, {
        content: json.content,
        expectedEtag: json.expected_etag,
        operationId: json.operation_id,
        signal: c.req.raw.signal,
      });
      c.header("ETag", file.etag);
      c.header("Cache-Control", "no-store");
      return c.json(file);
    }),
  );

  const deliveryQuery = z.object({
    max_dim: z.coerce.number().int().min(1).max(4096).optional(),
    revision_id: z.string().optional(),
    relative_image: z.string().min(1).optional(),
  });

  sessionsRoutes.post(
    "/:sessionId/files/:fileId/delivery",
    defineHandler({ param: fileParamSchema, query: deliveryQuery })(async (c, { param, query }) =>
      c.json(await authorizeFileDelivery(param.sessionId, param.fileId, query)),
    ),
  );

  sessionsRoutes.get(
    "/:sessionId/files/:fileId/content",
    defineHandler({ param: fileParamSchema })(async (c, { param }) => {
      const capability = await authorizeFileDelivery(param.sessionId, param.fileId);
      c.header("Cache-Control", "no-store");
      return c.redirect(capability.url, 307);
    }),
  );

  sessionsRoutes.post(
    "/:sessionId/forks",
    defineHandler({
      param: sessionParamSchema,
      json: z.object({ message_id: z.string().min(1).max(32), request_id: z.string().min(8).max(64) }).strict(),
    })(async (c, { param, json }) => c.json(await forkSession(param.sessionId, json.message_id, json.request_id), 201)),
  );

  sessionsRoutes.delete(
    "/:sessionId",
    defineHandler({ param: sessionParamSchema })(async (c, { param }) => {
      await deleteSession(param.sessionId, async (id, turnId) => {
        await cancelRun(id, turnId);
      });
      return c.body(null, 204);
    }),
  );

  return sessionsRoutes;
}
