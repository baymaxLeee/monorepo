import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { runs as runsService } from "../../../bootstrap/runs.js";
import { sessions as sessionsService } from "../../../bootstrap/sessions.js";
import { createTurnHost } from "../../../bootstrap/turn-host.js";
import { closeSql, getSql } from "../../../infrastructure/persistence/index.js";
import { listenModelRunSettings } from "../../../infrastructure/persistence/settings-listener.js";

const { createAgentRunResponse } = runsService;
const { createSession, updateSessionModel } = sessionsService;

for (const timing of ["before admission", "during sampling", "late listener", "repeated update"] as const)
  test(
    "a streaming Turn uses the provider selected by each persisted settings revision, " + timing,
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
      const session = await createSession({
        request_id: randomUUID(),
        provider_id: original.id,
        model: original.model,
      });
      const stale = timing === "before admission";
      const late = timing === "late listener";
      const switchProvider = () =>
        updateSessionModel(session.id, { providerId: next.id, model: next.model, reasoningEffort: "high" });
      if (stale) await switchProvider();
      let listener = late ? undefined : await listenModelRunSettings();
      t.after(async () => {
        await listener?.unlisten();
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
        const capability = first && !stale ? original : next;
        assert.equal(url.origin, new URL(capability.baseUrl).origin);
        assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${capability.accessToken}`);
        if (first && !stale) {
          await switchProvider();
          if (timing === "repeated update") await switchProvider();
        }
        if (late && samples.length === 2) listener = await listenModelRunSettings();
        if (first && !late && !stale) {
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
            memory: null,
            toolGrant: "test-grant",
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
        createTurnHost(),
      );
      let stream = "";
      for await (const chunk of response.body!) {
        stream += new TextDecoder().decode(chunk);
        if (stream.includes('"effectiveAt":"next-step"')) finishFirst();
      }
      const initial = stale ? next : original;
      assert.deepEqual(samples, [initial.model, next.model], stream);
      const [admission] = await getSql()`SELECT recovery_snapshot_json FROM session_turn_attempts
        WHERE session_id=${session.id} ORDER BY attempt_epoch LIMIT 1`;
      assert.equal(admission?.recovery_snapshot_json.execution.providerBinding.id, initial.id);
      assert.equal(switches, 1);
      assert.deepEqual(
        Array.from(stream.matchAll(/"settingsRevision":"2","effectiveAt":"(.*?)"/g), (match) => match[1]),
        [stale ? "current-step" : "next-step", "current-step"],
      );
      const boundaries = await getSql()`SELECT snapshot_json AS snapshot FROM session_turn_recovery_boundaries
    WHERE session_id=${session.id}`;
      assert.equal(boundaries.length, 1);
      const last = boundaries[0]!.snapshot.execution;
      assert.equal(last.providerBinding.id, next.id);
      assert.match(last.instructions.policy, /<communication_policy>/);
      assert.match(last.instructions.temporalEnvironment, /Today's date/);
      const rows =
        await getSql()`SELECT settings_revision FROM session_model_runs WHERE session_id=${session.id} ORDER BY ordinal`;
      assert.deepEqual(
        rows.map((row) => Number(row.settings_revision)),
        [stale ? 2 : 1, 2],
      );
    },
  );
