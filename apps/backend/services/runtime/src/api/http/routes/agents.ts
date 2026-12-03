import { zValidator } from "@hono/zod-validator";
import { validateResolvedSnapshot, type ResolvedTurnPluginSnapshot } from "@repo/agent-runtime";
import { Hono } from "hono";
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
import { delegatedTaskTrace } from "../../../application/agent/runs/delegation.js";
import { wakeSessionTurn } from "../../../application/agent/runs/run.js";
import type { ToolCatalog } from "../../../application/agent/tools/catalog.js";
import { RequestError } from "../../../application/errors.js";
import { callSessionAppTool } from "../../../application/mcp-app-call.js";
import { logger } from "../../../infrastructure/observability/logger.js";
import { mediaCapabilitiesSchema, providerCapabilitySchema } from "../../../infrastructure/provider/capability.js";

export function createAgentsRoutes(dependencies: { toolCatalog: ToolCatalog }) {
  const agentsRoutes = new Hono();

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
    zValidator(
      "json",
      z
        .object({
          tool_call_id: z.string().min(1),
          name: z.string().min(1),
          arguments: z.record(z.string(), z.unknown()),
          plugins: pluginSnapshotSchema,
        })
        .strict(),
    ),
    async (c) => {
      const input = c.req.valid("json");
      c.header("Cache-Control", "no-store");
      return c.json(
        await callSessionAppTool(
          c.req.param("sessionId"),
          input.tool_call_id,
          input.name,
          input.arguments,
          input.plugins,
          c.req.raw.signal,
        ),
      );
    },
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
      generate_title: z.boolean().optional(),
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
    zValidator("json", runSchema, (result) => {
      if (!result.success) {
        logger.warn({ issues: z.flattenError(result.error) }, "invalid run request");
      }
    }),
    async (c) => {
      const sessionId = c.req.param("sessionId");
      const payload = c.req.valid("json");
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
          generateTitle: payload.generate_title,
        },
        dependencies.toolCatalog,
      );
    },
  );

  agentsRoutes.get("/:sessionId/stream", async (c) => resumeAgentRunResponse(c.req.param("sessionId")));

  agentsRoutes.get("/:sessionId/agents/tasks/:taskId/trace", async (c) =>
    c.json(await delegatedTaskTrace(c.req.param("sessionId"), c.req.param("taskId"))),
  );

  agentsRoutes.get("/:sessionId/agents/runs/:runId/trace", async (c) => {
    const trace = await getAgentRunTrace(c.req.param("sessionId"), c.req.param("runId"));
    return c.json(trace);
  });

  agentsRoutes.post("/:sessionId/agents/runs/:runId/inputs", zValidator("json", runInputSchema), async (c) => {
    const sessionId = c.req.param("sessionId");
    const runId = c.req.param("runId");
    const payload = c.req.valid("json");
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
  });

  agentsRoutes.get("/:sessionId/agents/runs/:runId/inputs", async (c) => {
    const inputs = await listAgentRunInputs({
      sessionId: c.req.param("sessionId"),
      runId: c.req.param("runId"),
    });
    return c.json(inputs);
  });

  agentsRoutes.get("/:sessionId/agents/runs/:runId/inputs/:clientMessageId", async (c) => {
    const input = await getAgentRunInput({
      sessionId: c.req.param("sessionId"),
      runId: c.req.param("runId"),
      clientMessageId: c.req.param("clientMessageId"),
    });
    return c.json(input);
  });

  agentsRoutes.post("/:sessionId/agents/runs/:runId/cancel", async (c) => {
    const sessionId = c.req.param("sessionId");
    const runId = c.req.param("runId");
    await getAgentRunTrace(sessionId, runId);
    const cancelled = await cancelRun(sessionId, runId);
    const run = await getAgentRunTrace(sessionId, runId);
    return c.json({ cancelled, status: run.status });
  });

  return agentsRoutes;
}
