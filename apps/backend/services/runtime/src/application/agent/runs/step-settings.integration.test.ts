import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { and, eq, sql } from "drizzle-orm";

import { getDb, getSql } from "../../../infrastructure/persistence/index.js";
import {
  assetClaimIntents,
  threadSettings,
  threads,
  turnAttempts,
  turnLeases,
  threadTurns,
  turnSteps,
} from "../../../infrastructure/persistence/schema.js";
import { startTurnStepSettingsListener } from "../../../infrastructure/persistence/turn-step-settings.js";
import { publishSessionFile } from "../../session-files.js";
import { updateTurnSettings } from "../../turn-settings.js";
import {
  serializeTurnStepSettings,
  TURN_STEP_SETTINGS_CHANNEL,
  trackTurnStepSettings,
  type TurnStepSettings,
} from "../../turn-step-settings.js";
import { ToolCatalog } from "../tools/catalog.js";
import { createAgentRunResponse } from "./run.js";
import { acceptAgentRunInput } from "./steering.js";

const enabled = process.env.RUNTIME_POSTGRES_INTEGRATION === "1";
after(async () => {
  if (enabled) await getSql().end();
});
const identifier = (prefix: string) => `${prefix}_${randomUUID().slice(0, 18)}`;
for (const authorized of [true, false])
  test(
    authorized
      ? "running cloud Turn captures model, effort and permissions on its next provider request"
      : "a rejected step-provider renewal fails the Turn before either provider is sampled again",
    { skip: !enabled },
    async () => {
      const sessionId = identifier("cv");
      const createdAt = new Date();
      await getDb().transaction(async (tx) => {
        await tx.insert(threads).values({
          id: sessionId,
          createRequestId: identifier("create"),
          createdAt,
          updatedAt: createdAt,
        });
        // Thread creation persists revision one without creating or resolving a Turn.
        await tx.insert(threadSettings).values({
          threadId: sessionId,
          revision: 1n,
          providerId: "test-provider",
          model: "",
          reasoningEffort: "medium",
          authorizationMode: "ask-for-approval",
          createdAt,
        });
      });
      const originalFetch = globalThis.fetch;
      const provider = {
        id: "test-provider",
        model: "test-model",
        baseUrl: "https://8.8.8.8/v1",
        apiKey: "test-key",
        contextWindow: 128000,
        maxOutputTokens: 4096,
        supportsImageInput: false,
      };
      const next = {
        ...provider,
        id: "second-provider",
        model: "second-model",
        baseUrl: "https://1.1.1.1/v1",
        maxOutputTokens: 2048,
      };
      const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
      let renewals = 0;
      let attachmentId: string | undefined;
      let futureTurnSettingsRevision: bigint | undefined;
      globalThis.fetch = async (url, init) => {
        const endpoint = url instanceof Request ? url.url : String(url);
        if (endpoint.endsWith(`/internal/sessions/${sessionId}/providers/${next.id}`)) {
          assert.equal(new Headers(init?.headers).get("X-Caller-Service"), "runtime");
          renewals++;
          return authorized ? Response.json(next) : new Response(null, { status: 403 });
        }
        assert.ok(endpoint.endsWith("/responses"), endpoint);
        requests.push({ url: endpoint, body: JSON.parse(String(init?.body)) });
        const first = requests.length === 1;
        if (first) {
          if (authorized) {
            const file = await publishSessionFile({
              sessionId,
              assetId: randomUUID(),
              revisionId: randomUUID(),
              title: "README.md",
              filename: "README.md",
              mediaType: "text/markdown",
              sizeBytes: 5,
              sha256: "a".repeat(64),
              workspacePath: "/workspace/sources/attachments/late/README.md",
              idempotencyKey: identifier("upload"),
              writerType: "user",
            });
            attachmentId = file.id;
            const [turn] = await getDb().select().from(threadTurns).where(eq(threadTurns.threadId, sessionId));
            await acceptAgentRunInput({
              sessionId,
              runId: turn!.id,
              clientMessageId: "late-supplement",
              mode: "follow-up",
              parts: [
                {
                  type: "file",
                  url: `/api/chat-server/sessions/${sessionId}/files/${file.id}/content`,
                  mediaType: file.mime_type,
                  filename: file.filename,
                },
                { type: "text", text: "Explain this file and continue." },
              ],
            });
          }
          const [active] = await getDb()
            .select({ turnId: turnLeases.turnId, attemptEpoch: turnLeases.attemptEpoch })
            .from(turnLeases)
            .where(eq(turnLeases.threadId, sessionId));
          assert.ok(active, "the running Turn must publish an exact attempt identity");
          const [threadBeforeTurnUpdate] = await getDb().select().from(threads).where(eq(threads.id, sessionId));
          futureTurnSettingsRevision = threadBeforeTurnUpdate?.currentSettingsRevision;
          const update = await updateTurnSettings({
            threadId: sessionId,
            turnId: active.turnId,
            attemptEpoch: active.attemptEpoch,
            patch: {
              providerId: next.id,
              model: next.model,
              reasoningEffort: "high",
              authorizationMode: "full-access",
            },
          });
          assert.equal(update.status, "applied");
        }
        const responseId = `resp_${requests.length}`;
        const args = JSON.stringify({ query: "write_file" });
        const call = { type: "function_call", id: "fc_search", call_id: "call_search", name: "tool_search" };
        const events = [
          {
            type: "response.created",
            response: { id: responseId, created_at: 1700000000, model: first ? provider.model : next.model },
          },
          ...(first
            ? [
                {
                  type: "response.output_item.added",
                  output_index: 0,
                  item: { ...call, arguments: "", status: "in_progress" },
                },
                { type: "response.function_call_arguments.delta", item_id: call.id, output_index: 0, delta: args },
                {
                  type: "response.output_item.done",
                  output_index: 0,
                  item: { ...call, arguments: args, status: "completed" },
                },
              ]
            : [
                {
                  type: "response.output_item.added",
                  output_index: 0,
                  item: { type: "message", id: "msg_answer", phase: "final_answer" },
                },
                {
                  type: "response.output_text.delta",
                  item_id: "msg_answer",
                  output_index: 0,
                  content_index: 0,
                  delta: "finished",
                },
                {
                  type: "response.output_item.done",
                  output_index: 0,
                  item: { type: "message", id: "msg_answer", phase: "final_answer" },
                },
              ]),
          {
            type: "response.completed",
            response: { incomplete_details: null, usage: null, reasoning: null, service_tier: null },
          },
        ];
        return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
          headers: { "content-type": "text/event-stream" },
        });
      };
      try {
        const response = await createAgentRunResponse(
          sessionId,
          [{ id: identifier("msg"), role: "user", parts: [{ type: "text", text: "Inspect tools" }] }],
          {
            expectedRevision: 0,
            trigger: "submit-message",
            requestId: identifier("req"),
            generateTitle: false,
            capabilities: {
              provider,
              media: { providers: [] },
              skills: [],
              memories: [],
              plugins: {
                schemaVersion: 1,
                snapshotId: identifier("snapshot"),
                snapshotDigest: `sha256:${"a".repeat(64)}`,
                plugins: [],
                connectionGrants: [],
              },
            },
          },
          new ToolCatalog(),
        );
        const stream = await response.text();
        if (!authorized) {
          assert.equal(renewals, 1);
          assert.equal(requests.length, 1);
          assert.match(stream, /"status":"failed"/);
          return;
        }
        assert.match(stream, /finished/, stream.slice(-1200));
        assert.match(stream, /"type":"data-thread-settings"/);
        assert.match(
          stream,
          /"providerId":"second-provider","reasoningEffort":"high","authorizationMode":"full-access","settingsRevision":"\d+","effectiveAt":"next-step"/,
        );
        assert.match(
          stream,
          /"providerId":"second-provider","reasoningEffort":"high","authorizationMode":"full-access","settingsRevision":"\d+","effectiveAt":"current-step"/,
        );
        assert.equal(renewals, 1);
        assert.deepEqual(
          requests.map((request) => [request.url, request.body.model]),
          [
            [provider.baseUrl + "/responses", provider.model],
            [next.baseUrl + "/responses", next.model],
          ],
        );
        assert.deepEqual(
          requests.map(({ body }) => (body.reasoning as { effort: string }).effort),
          ["medium", "high"],
        );
        const supplement = (requests[1]!.body.input as Array<{ role?: string; content?: unknown }>).find(
          (item) => item.role === "user" && JSON.stringify(item.content).includes("Explain this file and continue."),
        );
        assert.match(JSON.stringify(supplement?.content), /sources\/attachments\/late\/README.md/);
        const receipt = stream
          .split("\n")
          .filter((line) => line.startsWith("data: {"))
          .map((line) => JSON.parse(line.slice(6)))
          .find((part) => part.type === "steering-message");
        assert.equal(receipt.id, "late-supplement");
        assert.deepEqual(receipt.parts, [
          {
            type: "file",
            url: `/api/chat-server/sessions/${sessionId}/files/${attachmentId}/content`,
            mediaType: "text/markdown",
            filename: "README.md",
          },
          { type: "text", text: "Explain this file and continue." },
        ]);
        assert.equal(requests[1]?.body.max_output_tokens, 2048);
        assert.equal(requests[1]?.body.previous_response_id, undefined);
        assert.match(JSON.stringify(requests[1]?.body), /call_search/);
        const [thread] = await getDb().select().from(threads).where(eq(threads.id, sessionId));
        assert.equal(
          thread?.currentSettingsRevision,
          futureTurnSettingsRevision,
          "a Turn-scoped update must not change settings admitted by future Turns",
        );
        const runs = await getDb().select().from(threadTurns).where(eq(threadTurns.threadId, sessionId));
        assert.equal(runs.length, 1);
        const steps = await getDb()
          .select({
            kind: turnSteps.kind,
            providerId: threadSettings.providerId,
            model: threadSettings.model,
            reasoningEffort: threadSettings.reasoningEffort,
            authorizationMode: threadSettings.authorizationMode,
          })
          .from(turnSteps)
          .innerJoin(
            threadSettings,
            and(
              eq(threadSettings.threadId, turnSteps.threadId),
              eq(threadSettings.revision, turnSteps.settingsRevision),
            ),
          )
          .where(eq(turnSteps.turnId, runs[0]!.id))
          .orderBy(turnSteps.stepIndex);
        assert.deepEqual(
          steps.filter((step) => step.kind === "model").map(({ kind: _, ...settings }) => settings),
          [
            {
              providerId: provider.id,
              model: provider.model,
              reasoningEffort: "medium",
              authorizationMode: "ask-for-approval",
            },
            {
              providerId: next.id,
              model: next.model,
              reasoningEffort: "high",
              authorizationMode: "full-access",
            },
          ],
        );
      } finally {
        globalThis.fetch = originalFetch;
        if (attachmentId) await getDb().delete(assetClaimIntents).where(eq(assetClaimIntents.ownerId, attachmentId));
        await getDb().delete(threads).where(eq(threads.id, sessionId));
      }
    },
  );

test(
  "a remote settings commit targets one exact active Turn attempt without changing future settings",
  { skip: !enabled },
  async () => {
    const sessionId = identifier("notify");
    const turnId = identifier("turn");
    const initial: TurnStepSettings = {
      threadId: sessionId,
      turnId,
      attemptEpoch: 1n,
      revision: 1n,
      providerId: "test-provider",
      model: "test-model",
      reasoningEffort: "medium",
      authorizationMode: "ask-for-approval",
    };
    const createdAt = new Date();
    await getDb().transaction(async (tx) => {
      await tx.insert(threads).values({
        id: sessionId,
        createRequestId: identifier("create"),
        createdAt,
        updatedAt: createdAt,
      });
      await tx.insert(threadSettings).values({
        threadId: sessionId,
        revision: initial.revision,
        providerId: initial.providerId,
        model: initial.model,
        reasoningEffort: initial.reasoningEffort,
        authorizationMode: initial.authorizationMode,
        createdAt,
      });
      await tx.insert(threadTurns).values({
        id: turnId,
        threadId: sessionId,
        ordinal: 1n,
        status: "running",
        startedAt: createdAt,
      });
      await tx.insert(turnAttempts).values({
        turnId,
        attemptEpoch: initial.attemptEpoch,
        threadId: sessionId,
        operation: "internal",
        settingsRevision: initial.revision,
        nextSettingsRevision: initial.revision,
        status: "running",
        startedAt: createdAt,
      });
      await tx.insert(turnLeases).values({
        threadId: sessionId,
        turnId,
        attemptEpoch: initial.attemptEpoch,
        heartbeatAt: createdAt,
        expiresAt: new Date(createdAt.getTime() + 60_000),
      });
    });
    const tracker = trackTurnStepSettings(initial);
    const listener = await startTurnStepSettingsListener();
    try {
      const next: TurnStepSettings = {
        ...initial,
        revision: 2n,
        model: "remote-model",
        reasoningEffort: "high",
      };
      await getDb().transaction(async (tx) => {
        await tx.insert(threadSettings).values({
          threadId: sessionId,
          revision: next.revision,
          providerId: next.providerId,
          model: next.model,
          reasoningEffort: next.reasoningEffort,
          authorizationMode: next.authorizationMode,
          createdAt: new Date(),
        });
        await tx
          .update(turnAttempts)
          .set({ nextSettingsRevision: next.revision })
          .where(and(eq(turnAttempts.turnId, turnId), eq(turnAttempts.attemptEpoch, initial.attemptEpoch)));
        await tx.execute(sql`SELECT pg_notify(${TURN_STEP_SETTINGS_CHANNEL}, ${serializeTurnStepSettings(next)})`);
      });

      for (let attempt = 0; attempt < 100 && tracker.snapshot().revision !== next.revision; attempt++) await delay(10);
      assert.deepEqual(tracker.snapshot(), next);
      const [thread] = await getDb().select().from(threads).where(eq(threads.id, sessionId));
      assert.equal(thread?.currentSettingsRevision, 1n);
    } finally {
      await listener.unlisten();
      tracker.close();
      await getDb().delete(threads).where(eq(threads.id, sessionId));
    }
  },
);
