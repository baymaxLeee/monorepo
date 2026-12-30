import { createModelApprovalReviewer } from "@repo/runtime-core/testing";
import { readUIMessageStream, streamText } from "ai";
import { describe, expect, it } from "vitest";

import type { ModelCallInput } from "../src/runtime/local-model";
import { localModel, platformModelCall } from "../src/runtime/local-model";

async function collect<T>(stream: ReadableStream<T>) {
  const results: T[] = [];
  await stream.pipeTo(
    new WritableStream<T>({
      write(part) {
        results.push(part);
      },
    }),
  );
  return results;
}

describe("Local model", () => {
  const config = {
    providerId: "p",
    binding: "a".repeat(64),
    supportsImageInput: true,
    reasoningEffort: "medium" as const,
    model: "fixture",
    contextWindow: 10000,
    maxOutputTokens: 2000,
  };
  const prompt = [{ role: "user" as const, content: [{ type: "text" as const, text: "hello" }] }];
  it.each(["", "**核对三年预算**"])(
    "streams only provider summaries to local Chat without provider metadata (%s)",
    async (summary) => {
      const item = { id: "r1", type: "reasoning", encrypted_content: null };
      const events = [
        { type: "response.output_item.added", output_index: 0, item },
        { type: "response.reasoning_text.delta", item_id: item.id, content_index: 0, delta: "**private**" },
        { type: "response.reasoning_text.done", item_id: item.id, content_index: 0, text: "**private**" },
        ...(summary
          ? [{ type: "response.reasoning_summary_text.delta", item_id: item.id, summary_index: 0, delta: summary }]
          : []),
        { type: "response.output_item.done", output_index: 0, item },
        {
          type: "response.completed",
          response: { incomplete_details: null, usage: null, reasoning: null, service_tier: null },
        },
      ];
      const model = localModel(
        config,
        platformModelCall(
          async () =>
            new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
              headers: { "content-type": "text/event-stream" },
            }),
        ),
      );
      const stream = streamText({ model, messages: prompt }).toUIMessageStream();
      const states = [];
      for await (const message of readUIMessageStream({ stream, terminateOnError: true })) {
        const part = message.parts.at(-1);
        if (part?.type !== "reasoning") continue;
        expect(part.id).toBeTruthy();
        expect(part.providerMetadata).toBeUndefined();
        states.push([part.state, part.text]);
      }
      expect(states).toContainEqual(["streaming", summary]);
      expect(states.at(-1)).toEqual(["done", summary]);
      expect(JSON.stringify(states)).not.toContain("private");
    },
  );
  it("reports premature EOF through the SDK without completing a partial tool", async () => {
    const model = localModel(
      config,
      platformModelCall(async (id, binding, body) => {
        expect([id, binding]).toEqual([config.providerId, config.binding]);
        expect(JSON.parse(body)).toMatchObject({
          model: "fixture",
          store: false,
          stream: true,
          max_output_tokens: 2000,
        });
        const frame = {
          type: "response.output_item.added",
          output_index: 0,
          item: { type: "function_call", name: "bash", id: "fc_1", call_id: "c", arguments: "" },
        };
        return new Response("data: " + JSON.stringify(frame) + "\n\n", {
          headers: { "Content-Type": "text/event-stream" },
        });
      }),
    );
    const { stream } = await model.doStream({ prompt });
    const events = await collect(stream);
    expect(events.some((event) => event.type === "tool-call")).toBe(false);
    expect(events.at(-1)).toMatchObject({
      type: "finish",
      finishReason: { unified: "interrupted" },
    });
  });
  it("does not publish provider diagnostics when a frame is invalid", async () => {
    const model = localModel(
      config,
      platformModelCall(
        async () =>
          new Response('data: {"type":"response.output_text.delta","delta":{"diagnostic":"private"}}\n\n', {
            headers: { "Content-Type": "text/event-stream" },
          }),
      ),
    );
    const { stream } = await model.doStream({ prompt });
    const events = await collect(stream);
    expect(events.at(-1)).toMatchObject({
      type: "error",
      error: { code: "model_stream_interrupted", retryable: false },
    });
  });
  it("keeps abort coupled to a model request before headers", async () => {
    const abort = new AbortController();
    const model = localModel(
      config,
      platformModelCall(async (_id, _binding, _body, signal) => {
        expect(signal).toBe(abort.signal);
        abort.abort();
        signal!.throwIfAborted();
        throw new Error("unreachable");
      }),
    );
    await expect(model.doStream({ prompt, abortSignal: abort.signal })).rejects.toMatchObject({ name: "AbortError" });
  });

  it("preserves a structured response format across the local transport", async () => {
    const requests: ModelCallInput[] = [];
    const model = localModel(
      {
        providerId: "provider",
        binding: "a".repeat(64),
        supportsImageInput: true,
        reasoningEffort: "medium",
        model: "model",
        contextWindow: 10_000,
        maxOutputTokens: 1_000,
      },
      async (request) => {
        requests.push(request);
        return new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            controller.enqueue({ type: "text-start", id: "decision" });
            controller.enqueue({
              type: "text-delta",
              id: "decision",
              delta: JSON.stringify({
                risk_level: "low",
                user_authorization: "high",
                outcome: "allow",
                rationale: "Requested version check",
              }),
            });
            controller.enqueue({ type: "text-end", id: "decision" });
            controller.enqueue({
              type: "finish",
              finishReason: { unified: "stop", raw: "stop" },
              usage: {
                inputTokens: { total: 12, noCache: 12, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 8, text: 8, reasoning: 0 },
              },
            });
            controller.close();
          },
        });
      },
    );

    const input = { command: "docker version", sandbox_permissions: "require_escalated" };
    const reviewer = createModelApprovalReviewer(
      () => model,
      (_request, invoke) =>
        invoke(async () => {
          throw new Error("Unexpected inspection");
        }),
      async () => [
        { author: "user", content: "Check my local Docker version" },
        { author: "assistant", content: [{ type: "tool-call", toolCallId: "pending", toolName: "bash", input }] },
      ],
      {
        inputCapacity: () => 9000,
        run: async () => {
          throw new Error("Unexpected inspection");
        },
      },
    );
    const decision = await reviewer.review({
      toolCallId: "pending",
      category: "exec-policy-rule",
      reason: "Host Docker socket",
      action: {
        toolName: "bash",
        action: input,
        authority: { permissionProfile: { type: "disabled" } },
        policyRevision: "policy",
      },
    });

    expect(decision.outcome).toBe("approve");
    expect(requests).toHaveLength(1);
    expect(requests[0]?.options.tools).toMatchObject([{ name: "bash" }]);
    expect(requests[0]?.options.responseFormat).toMatchObject({
      type: "json",
      name: "approval_review",
      schema: { type: "object", required: expect.arrayContaining(["outcome"]) },
    });
  });
});
