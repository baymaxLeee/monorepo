import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { runs } from "../../../bootstrap/runs.js";
import { sessionAttachments } from "../../../bootstrap/server-app.js";
import { sessions } from "../../../bootstrap/sessions.js";
import { createTurnHost } from "../../../bootstrap/turn-host.js";
import { closeSql, getSql } from "../../../infrastructure/persistence/index.js";
import { createAgentsRoutes } from "./agents.js";
import { createSessionsRoutes } from "./sessions.js";

function resourceGrants() {
  return { knowledge: { token: randomUUID(), expiresAt: new Date(Date.now() + 1800000).toISOString() } };
}

for (const timing of ["while sampling", "after parking"] as const) {
  test(
    "changing authorization " + timing + " continues the same Turn after browser approval",
    {
      skip: process.env.RUNTIME_POSTGRES_INTEGRATION !== "1",
      timeout: 15000,
    },
    async (t) => {
      const provider = {
        id: "provider",
        model: "model",
        accessToken: "test",
        baseUrl: "https://8.8.8.8/v1",
        contextWindow: 128000,
        maxOutputTokens: 256,
        supportsImageInput: false,
      };
      const capabilities = { provider, skills: [], memory: null, toolGrant: "test", resourceGrants: resourceGrants() };
      const { id } = await sessions.createSession({
        request_id: randomUUID(),
        provider_id: provider.id,
        model: provider.model,
      });
      const turnHost = createTurnHost();
      t.after(async () => {
        await runs.closeSessionRunners(turnHost);
        await getSql()`DELETE FROM sessions WHERE id=${id}`;
        await closeSql();
      });
      const agents = createAgentsRoutes({ sessions, runs, turnHost });
      const settings = createSessionsRoutes({ sessions, runs, turnHost, attachments: sessionAttachments() });
      const headers = { "Content-Type": "application/json", "X-Authenticated-User-ID": "user" };
      async function changeMode() {
        const response = await settings.request("/" + id + "/authorization-mode", {
          method: "PATCH",
          headers,
          body: JSON.stringify({ authorization_mode: "full-access" }),
        });
        assert.equal(response.status, 200, await response.text());
      }
      const samples: string[] = [];
      let renewals = 0;
      t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : input.toString());
        if (url.pathname === "/internal/sessions/" + id + "/capabilities") {
          renewals++;
          return Response.json({ ...capabilities, resourceGrants: resourceGrants() });
        }
        assert.equal(url.pathname, "/v1/responses");
        samples.push(String(init?.body));
        const first = samples.length === 3;
        if (first && timing === "while sampling") await changeMode();
        const response = { id: "resp_" + samples.length, created_at: 1700000000, model: provider.model };
        const [name, params, callId] = [
          ["load_plugin", { id: "browser@builtin" }, "activate"],
          ["tool_search", { query: "browser__open" }, "discover"],
          ["browser__open", { url: "https://example.test/" }, "open"],
        ][Math.min(2, samples.length - 1)]!;
        const call = { type: "function_call", id: "fc_" + samples.length, call_id: callId, name };
        const args = JSON.stringify(params);
        const events = [
          { type: "response.created", response },
          ...(samples.length <= 3
            ? [
                {
                  type: "response.output_item.added",
                  output_index: 0,
                  item: { ...call, arguments: "", status: "in_progress" },
                },
                { type: "response.function_call_arguments.delta", output_index: 0, item_id: call.id, delta: args },
                {
                  type: "response.output_item.done",
                  output_index: 0,
                  item: { ...call, arguments: args, status: "completed" },
                },
              ]
            : [
                { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg" } },
                {
                  type: "response.output_text.delta",
                  item_id: "msg",
                  output_index: 0,
                  content_index: 0,
                  delta: "continued",
                },
                { type: "response.output_item.done", output_index: 0, item: { type: "message", id: "msg" } },
              ]),
          { type: "response.completed", response: { ...response, incomplete_details: null, usage: null } },
        ];
        return new Response(events.map((event) => "data: " + JSON.stringify(event) + "\n\n").join(""), {
          headers: { "content-type": "text/event-stream" },
        });
      });
      const response = await agents.request("/" + id + "/stream", {
        method: "POST",
        headers,
        body: JSON.stringify({
          capabilities,
          request_id: randomUUID(),
          trigger: "submit-message",
          expected_revision: 0,
          message: { id: "user", role: "user", parts: [{ type: "text", text: "Open a page" }] },
        }),
      });
      const stream = await response.text();
      assert.equal(response.status, 200, stream);
      const session = sessions.runtimeSession(id);
      if (timing === "after parking") {
        const { view } = await session.load();
        assert.deepEqual(
          Object.values(view.interactions).map((row) => row.status),
          ["open"],
          stream,
        );
        await changeMode();
      }
      await runs.closeSessionRunners(turnHost);
      const { view } = await session.load();
      const turns = Object.values(view.turns);
      assert.deepEqual(
        turns.map((row) => row.outcome),
        ["completed"],
        JSON.stringify(turns.map((row) => row.error)),
      );
      assert.deepEqual(
        Object.values(view.interactions).map((row) => row.outcome),
        ["withdrawn"],
      );
      assert.equal(view.calls.open?.outcome, "rejected");
      assert.deepEqual(
        Object.values(view.attempts).map((row) => row.callId),
        ["activate", "discover"],
      );
      assert.deepEqual(
        Object.values(view.effects).map((row) => row.callId),
        ["activate", "discover"],
      );
      assert.deepEqual(
        Object.values(view.modelRuns).map((row) => row.settingsRevision),
        [1, 1, 1, 2],
      );
      assert.equal(samples.length, 4);
      assert.equal(renewals, timing === "after parking" ? 1 : 0);
      const listings = samples.map((sample) => {
        const { instructions } = JSON.parse(sample) as { instructions: string };
        return instructions.match(/<available_plugins>.*?<\/available_plugins>/gs);
      });
      assert.equal(listings[0]?.length, 1);
      assert.ok(listings[0]?.[0]?.includes('load_plugin({"id":"browser@builtin"})'));
      for (const listing of listings.slice(1)) assert.deepEqual(listing, listings[0]);
      assert.match(samples[0]!, /ask-for-approval/);
      assert.match(samples[3]!, /full-access/);
      assert.match(samples[3]!, /The execution policy changed before approval/);
      const reply = (await sessions.listMessages(id)).at(-1);
      assert.equal(reply?.status, "ok");
      assert.ok(reply.content.parts.some((part) => part.type === "text" && part.text === "continued"));
    },
  );
}
