import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { closeSql, getSql } from "../../../infrastructure/persistence/index.js";
import { listenModelRunSettings } from "../../../infrastructure/persistence/settings-listener.js";
import { createSession, updateSessionModel } from "../../session-runtime.js";
import { ToolCatalog } from "../tools/catalog.js";
import { createAgentRunResponse } from "./run.js";

test(
  "one Session update switches the next provider request in a streaming Turn",
  {
    skip: process.env.RUNTIME_POSTGRES_INTEGRATION !== "1",
    timeout: 15000,
  },
  async (t) => {
    const original = {
      id: "original",
      model: "first-model",
      accessToken: "test-first",
      baseUrl: "https://8.8.8.8/v1",
      contextWindow: 128000,
      maxOutputTokens: 256,
      supportsImageInput: false,
    };
    const next = {
      ...original,
      id: "next",
      model: "second-model",
      accessToken: "test-second",
      baseUrl: "https://8.8.4.4/v1",
    };
    const session = await createSession({ request_id: randomUUID(), provider_id: original.id, model: original.model });
    const listener = await listenModelRunSettings();
    t.after(async () => {
      await listener.unlisten();
      await getSql()`DELETE FROM sessions WHERE id=${session.id}`;
      await closeSql();
    });
    const samples: string[] = [];
    let switches = 0;
    let finishFirst!: () => void;
    const switched = new Promise<void>((resolve) => {
      finishFirst = resolve;
    });
    t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      if (url.pathname === `/internal/sessions/${session.id}/providers/next`) {
        assert.equal(new Headers(init?.headers).get("X-Caller-Service"), "runtime");
        switches++;
        return Response.json(next);
      }
      assert.equal(url.pathname, "/v1/responses");
      const { model } = JSON.parse(String(init?.body));
      samples.push(model);
      const first = samples.length === 1;
      const capability = first ? original : next;
      assert.equal(url.origin, new URL(capability.baseUrl).origin);
      assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${capability.accessToken}`);
      if (first) {
        await updateSessionModel(session.id, { providerId: next.id, model: next.model, reasoningEffort: "high" });
        await Promise.race([
          switched,
          delay(3000, undefined, { ref: false }).then(() => {
            throw new Error("the active stream did not receive the pending settings");
          }),
        ]);
      }
      const response = { id: `resp_${samples.length}`, created_at: 1700000000, model };
      const events = [
        { type: "response.created", response },
        { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg" } },
        { type: "response.output_text.delta", item_id: "msg", output_index: 0, content_index: 0, delta: "text" },
        { type: "response.output_item.done", output_index: 0, item: { type: "message", id: "msg" } },
        {
          type: first ? "response.incomplete" : "response.completed",
          response: {
            ...response,
            incomplete_details: first ? { reason: "max_output_tokens" } : null,
            usage: null,
          },
        },
      ];
      return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
        headers: { "content-type": "text/event-stream" },
      });
    });
    const response = await createAgentRunResponse(
      session.id,
      [{ id: "user", role: "user", parts: [{ type: "text", text: "test" }] }],
      {
        capabilities: {
          provider: original,
          skills: [],
          memories: [],
          media: { providers: [] },
          plugins: {
            schemaVersion: 1,
            snapshotId: "test",
            snapshotDigest: `sha256:${"0".repeat(64)}`,
            plugins: [],
            connectionGrants: [],
          },
        },
        expectedRevision: 0,
        requestId: randomUUID(),
        trigger: "submit-message",
        principal: { type: "user", id: "user" },
        source: { channel: "chat" },
      },
      new ToolCatalog(),
    );
    let stream = "";
    for await (const chunk of response.body!) {
      stream += new TextDecoder().decode(chunk);
      if (stream.includes('"effectiveAt":"next-step"')) finishFirst();
    }
    assert.deepEqual(samples, [original.model, next.model], stream);
    assert.equal(switches, 1);
    assert.match(stream, /"settingsRevision":"2","effectiveAt":"current-step"/);
    const boundaries = await getSql()`SELECT snapshot_json AS snapshot FROM session_turn_recovery_boundaries
    WHERE session_id=${session.id} AND model_run_id IS NOT NULL ORDER BY boundary_ordinal`;
    assert.deepEqual(
      boundaries.map((row) => row.snapshot.execution.providerBinding.id),
      [original.id, next.id],
    );
    const allBoundaries = await getSql()`SELECT snapshot_json->'execution'->'instructions' AS frozen
      FROM session_turn_recovery_boundaries WHERE session_id=${session.id} ORDER BY boundary_ordinal`;
    assert.ok(allBoundaries.length >= 3);
    const first = allBoundaries[0]!.frozen;
    assert.match(first.policy, /<communication_policy>/);
    assert.match(first.temporalEnvironment, /Today's date/);
    for (const row of allBoundaries) assert.deepEqual(row.frozen, first);
    const rows =
      await getSql()`SELECT settings_revision FROM session_model_runs WHERE session_id=${session.id} ORDER BY ordinal`;
    assert.deepEqual(
      rows.map((row) => Number(row.settings_revision)),
      [1, 2],
    );
  },
);
