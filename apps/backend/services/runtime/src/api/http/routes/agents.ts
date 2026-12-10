import { validateResolvedSnapshot, type ResolvedTurnPluginSnapshot } from "@repo/agent-runtime";
import { Hono } from "hono";
import { defineHandler } from "hono/handler";
import { z } from "zod";

import {
  createAgentRunResponse,
  resumeAgentRunResponse,
  getAgentRunTrace,
  cancelRun,
  acceptAgentRunInput,
  getAgentRunInput,
  listAgentRunInputs,
} from "../../../application/agent/index.js";
import type { TurnCapabilities } from "../../../application/agent/runs/capabilities.js";
import { delegatedTaskStream } from "../../../application/agent/runs/delegation.js";
import { wakeSessionTurn } from "../../../application/agent/runs/run.js";
import type { ToolCatalog } from "../../../application/agent/tools/catalog.js";
import { RequestError } from "../../../application/errors.js";
import { callSessionAppTool } from "../../../application/mcp-app-call.js";
import { mediaCapabilitiesSchema, providerCapabilitySchema } from "../../../infrastructure/provider/capability.js";

export function createAgentsRoutes(dependencies: { toolCatalog: ToolCatalog }) {
  const agentsRoutes = new Hono();
  const sessionParamSchema = z.object({ sessionId: z.string().min(1) });
  const runParamSchema = sessionParamSchema.extend({ runId: z.string().min(1) });
  const taskParamSchema = sessionParamSchema.extend({ taskId: z.string().min(1) });
  const taskStreamQuerySchema = z.object({
    parent_session_id: z.string().min(1).optional(),
    cursor: z.coerce.number().int().nonnegative().optional(),
  });
  const inputParamSchema = runParamSchema.extend({ clientMessageId: z.string().min(1) });

  const skillFileSchema = z.discriminatedUnion("storageKind", [
    z.object({ storageKind: z.literal("inline"), mimeType: z.string().nullable(), content: z.string() }).strict(),
    z
      .object({
        storageKind: z.literal("asset"),
        mimeType: z.string().nullable(),
        assetId: z.string().min(1),
        revisionId: z.string().min(1),
        sizeBytes: z.number().int().nonnegative(),
        sha256: z.string().regex(/^[a-f0-9]{64}$/),
        url: z.string().min(1),
      })
      .strict(),
  ]);
  const skillSnapshotSchema = z
    .object({
      id: z.string().min(1).max(128),
      name: z.string().min(1).max(128),
      description: z.string().max(4_096),
      body: z.string().min(1).max(1_048_576),
      files: z.record(z.string().min(1).max(1_024), skillFileSchema),
    })
    .strict()
    .refine((skill) => Object.keys(skill.files).length <= 128, "a skill may contain at most 128 files");
  const pluginSnapshotSchema = z.unknown().transform((value, context): ResolvedTurnPluginSnapshot => {
    try {
      validateResolvedSnapshot(value as ResolvedTurnPluginSnapshot);
      return value as ResolvedTurnPluginSnapshot;
    } catch (error) {
      context.addIssue({ code: "custom", message: error instanceof Error ? error.message : "invalid plugin snapshot" });
      return z.NEVER;
    }
  });
  agentsRoutes.post(
    "/:sessionId/mcp-apps/call",
    defineHandler({
      param: sessionParamSchema,
      json: z
        .object({
          tool_call_id: z.string().min(1),
          name: z.string().min(1),
          arguments: z.record(z.string(), z.unknown()),
          plugins: pluginSnapshotSchema,
        })
        .strict(),
    })(async (c, { param, json }) => {
      c.header("Cache-Control", "no-store");
      return c.json(
        await callSessionAppTool(
          param.sessionId,
          json.tool_call_id,
          json.name,
          json.arguments,
          json.plugins,
          c.req.raw.signal,
        ),
      );
    }),
  );
  const capabilitiesSchema = z
    .object({
      provider: providerCapabilitySchema,
      media: mediaCapabilitiesSchema,
      plugins: pluginSnapshotSchema,
      skills: z.array(skillSnapshotSchema).max(64),
      memories: z
        .array(
          z
            .object({
              id: z.string().min(1).max(32),
              category: z.string().min(1).max(40),
              content: z.string().min(1).max(2_000),
              confidence: z.number().int().min(0).max(100),
            })
            .strict(),
        )
        .max(64),
    })
    .strict();

  const runSchema = z
    .object({
      id: z.string().optional(),
      message: z.unknown(),
      trigger: z.enum(["submit-message", "regenerate-message"]),
      messageId: z.string().min(1).max(32).optional(),
      expected_revision: z.number().int().nonnegative(),
      request_id: z
        .string()
        .min(8)
        .max(64)
        .regex(/^[a-zA-Z0-9_-]+$/),
      client_capabilities: z
        .object({
          ui_agent: z.literal("ui-sdk").optional(),
        })
        .strict()
        .optional(),
      capabilities: capabilitiesSchema,
    })
    .strict();

  const runInputSchema = z
    .object({
      expected_run_id: z.string().min(1).max(32),
      client_message_id: z
        .string()
        .min(8)
        .max(64)
        .regex(/^[a-zA-Z0-9_-]+$/),
      parts: z
        .array(
          z.discriminatedUnion("type", [
            z.strictObject({ type: z.literal("text"), text: z.string().min(1).max(64_000) }),
            z.strictObject({
              type: z.literal("file"),
              url: z.string().min(1),
              filename: z.string().optional(),
              mediaType: z.string().min(1),
            }),
          ]),
        )
        .min(1),
      mode: z.enum(["follow-up", "next-turn"]).default("follow-up"),
    })
    .refine(
      ({ parts }) =>
        parts.filter((p) => p.type === "file").length <= 8 &&
        parts.reduce((sum, p) => sum + (p.type === "text" ? p.text.length : 0), 0) <= 64_000 &&
        parts.some((p) => p.type === "file" || p.text.trim()),
    );

  agentsRoutes.post(
    "/:sessionId/stream",
    defineHandler({ param: sessionParamSchema, json: runSchema })(async (c, { param, json: payload }) => {
      const sessionId = param.sessionId;
      if (payload.id && payload.id !== sessionId) {
        throw new RequestError("chat request id does not match the route session");
      }

      const capabilities = {
        ...payload.capabilities,
        ...(payload.client_capabilities?.ui_agent ? { client: { uiAgent: payload.client_capabilities.ui_agent } } : {}),
      } satisfies TurnCapabilities;
      const principalId = c.req.header("X-Authenticated-User-ID");
      if (!principalId) return c.json({ code: "unauthorized", message: "authenticated requester is required" }, 401);
      return createAgentRunResponse(
        sessionId,
        [payload.message],
        {
          capabilities,
          principal: { type: "user", id: principalId },
          source: { channel: "chat" },
          trigger: payload.trigger,
          messageId: payload.messageId,
          expectedRevision: payload.expected_revision,
          requestId: payload.request_id,
        },
        dependencies.toolCatalog,
      );
    }),
  );

  agentsRoutes.get(
    "/:sessionId/stream",
    defineHandler({ param: sessionParamSchema })(async (_c, { param }) => resumeAgentRunResponse(param.sessionId)),
  );

  agentsRoutes.get(
    "/:sessionId/agents/tasks/:taskId/stream",
    defineHandler({ param: taskParamSchema, query: taskStreamQuerySchema })(async (c, { param, query }) =>
      delegatedTaskStream(
        param.sessionId,
        param.taskId,
        { parentSessionId: query.parent_session_id, cursor: query.cursor },
        c.req.raw.signal,
      ),
    ),
  );

  agentsRoutes.get(
    "/:sessionId/agents/runs/:runId/trace",
    defineHandler({ param: runParamSchema })(async (c, { param }) => {
      const trace = await getAgentRunTrace(param.sessionId, param.runId);
      return c.json(trace);
    }),
  );

  agentsRoutes.post(
    "/:sessionId/agents/runs/:runId/inputs",
    defineHandler({
      param: runParamSchema,
      json: runInputSchema,
    })(async (c, { param, json: payload }) => {
      const { sessionId, runId } = param;
      if (payload.expected_run_id !== runId) throw new RequestError("expected agent run does not match route");
      const principalId = c.req.header("X-Authenticated-User-ID");
      if (!principalId) return c.json({ code: "unauthorized", message: "authenticated requester is required" }, 401);
      const input = await acceptAgentRunInput(
        {
          sessionId,
          runId,
          principalId,
          clientMessageId: payload.client_message_id,
          mode: payload.mode,
          parts: payload.parts,
        },
        c.req.raw.signal,
      );
      if (payload.mode === "follow-up") await wakeSessionTurn(runId, dependencies.toolCatalog);
      return c.json(input, 202);
    }),
  );

  agentsRoutes.get(
    "/:sessionId/agents/runs/:runId/inputs",
    defineHandler({ param: runParamSchema })(async (c, { param }) => {
      const inputs = await listAgentRunInputs({
        sessionId: param.sessionId,
        runId: param.runId,
      });
      return c.json(inputs);
    }),
  );

  agentsRoutes.get(
    "/:sessionId/agents/runs/:runId/inputs/:clientMessageId",
    defineHandler({ param: inputParamSchema })(async (c, { param }) => {
      const input = await getAgentRunInput({
        sessionId: param.sessionId,
        runId: param.runId,
        clientMessageId: param.clientMessageId,
      });
      return c.json(input);
    }),
  );

  agentsRoutes.post(
    "/:sessionId/agents/runs/:runId/cancel",
    defineHandler({ param: runParamSchema })(async (c, { param }) => {
      const { sessionId, runId } = param;
      await getAgentRunTrace(sessionId, runId);
      const cancelled = await cancelRun(sessionId, runId);
      const run = await getAgentRunTrace(sessionId, runId);
      return c.json({ cancelled, status: run.status });
    }),
  );

  return agentsRoutes;
}
