import assert from "node:assert/strict";
import test from "node:test";

import {
  createMediaToolManifests,
  manifestsToTools,
  type GenerateImagesInput,
  type GenerateVideoInput,
  type MediaToolPort,
} from "@repo/agent-runtime";
import { tool, type ToolSet } from "ai";
import { z } from "zod";

import { withActiveToolSpans, type ActiveToolWrapperDependencies } from "./cloud-turn.js";

type ExecutableTool = ToolSet[string] & {
  execute: (input: unknown, options: unknown) => unknown;
};

async function collect(value: unknown): Promise<unknown[]> {
  assert.ok(
    value && typeof value === "object" && Symbol.asyncIterator in value,
    "tool must synchronously return an AsyncIterable",
  );
  const results: unknown[] = [];
  for await (const item of value as AsyncIterable<unknown>) results.push(item);
  return results;
}

function dependencies(state: "execute" | "replay", replayOutput?: unknown): ActiveToolWrapperDependencies {
  return {
    assertRunLease: async () => undefined,
    claimToolEffect: async () => (state === "replay" ? { state, output: replayOutput } : { state }),
  };
}

const imageInput: GenerateImagesInput = {
  prompts: ["a red circle"],
  resolution: "1K",
  aspect_ratio: "1:1",
  reference_paths: [],
};

const videoInput: GenerateVideoInput = {
  prompt: "a red circle rolls across a white table",
  reference_paths: [],
  duration_seconds: 4,
  resolution: "480p",
  ratio: "16:9",
  generate_audio: true,
};

test("active tool instrumentation awaits image and video as one terminal result", async () => {
  const calls: string[] = [];
  const port: MediaToolPort = {
    generateImages: async () => {
      calls.push("image");
      return {
        files: [
          {
            file_id: "a".repeat(32),
            filename: "image.png",
            title: "image.png",
            media_type: "image/png",
            etag: `"${"b".repeat(32)}"`,
            updated: false,
            size_bytes: 3,
            workspace_path: "/workspace/image.png",
          },
        ],
      };
    },
    generateVideo: async () => {
      calls.push("video");
      return {
        files: [
          {
            file_id: "c".repeat(32),
            filename: "video.mp4",
            title: "video.mp4",
            media_type: "video/mp4",
            etag: `"${"d".repeat(32)}"`,
            updated: false,
            size_bytes: 4,
            workspace_path: "/workspace/video.mp4",
          },
        ],
      };
    },
  };
  const owned = new Set<string>();
  const tools = withActiveToolSpans(
    manifestsToTools(createMediaToolManifests(port)),
    new Map(),
    owned,
    { runId: "run", attemptEpoch: 1n },
    () => ({ attemptEpoch: 1n, stepIndex: 1 }),
    dependencies("execute"),
  );

  for (const [name, input] of [
    ["generate_images", imageInput],
    ["generate_video", videoInput],
  ] as const) {
    const result = (tools[name] as ExecutableTool).execute(input, { toolCallId: `${name}-call` });
    assert.equal(Boolean(result && typeof result === "object" && Symbol.asyncIterator in result), false);
    assert.equal(((await result) as { status: string }).status, "completed");
  }

  assert.deepEqual(calls, ["image", "video"]);
  assert.deepEqual([...owned], ["generate_images-call", "generate_video-call"]);
});

test("a completed media tool effect replays without entering the media host", async () => {
  const output = { ok: true, status: "completed", data: { files: [] } };
  let hostCalls = 0;
  const port: MediaToolPort = {
    generateImages: async () => {
      hostCalls += 1;
      throw new Error("host must not execute during replay");
    },
    generateVideo: async () => {
      hostCalls += 1;
      throw new Error("host must not execute during replay");
    },
  };
  const tools = withActiveToolSpans(
    manifestsToTools(createMediaToolManifests(port)),
    new Map(),
    new Set(),
    { runId: "run", attemptEpoch: 2n },
    () => ({ attemptEpoch: 1n, stepIndex: 2 }),
    dependencies("replay", output),
  );

  const result = (tools.generate_images as ExecutableTool).execute(imageInput, { toolCallId: "image-call" });
  assert.deepEqual(await result, output);
  assert.equal(hostCalls, 0);
});

test("a continued tool is fenced by the current attempt and attributed to its issuing model step", async () => {
  let claimed: Parameters<ActiveToolWrapperDependencies["claimToolEffect"]>[0] | undefined;
  const tools = withActiveToolSpans(
    {
      inspect: tool({
        inputSchema: z.object({ value: z.number() }),
        execute: async ({ value }) => ({ value }),
      }),
    },
    new Map(),
    new Set(),
    { runId: "run", attemptEpoch: 2n },
    () => ({ attemptEpoch: 1n, stepIndex: 4 }),
    {
      assertRunLease: async () => undefined,
      claimToolEffect: async (input) => {
        claimed = input;
        return { state: "execute" };
      },
    },
  );

  await (tools.inspect as ExecutableTool).execute({ value: 1 }, { toolCallId: "continued-call" });

  assert.equal(claimed?.attemptEpoch, 2n);
  assert.equal(claimed?.sourceAttemptEpoch, 1n);
  assert.equal(claimed?.stepIndex, 4);
});

test("instrumentation does not turn an explicitly streaming tool into a promised iterable", async () => {
  const tools = withActiveToolSpans(
    {
      observe: tool({
        inputSchema: z.object({}),
        metadata: {
          agent: {
            capability: "observe",
            effect: "read",
            execution: "inline",
            source: "builtin",
            trust: "open",
            streaming: true,
          },
        },
        async *execute() {
          yield { ok: true, status: "partial", data: { value: 1 } };
          yield { ok: true, status: "completed", data: { value: 2 } };
        },
      }),
    },
    new Map(),
    new Set(),
    { runId: "run", attemptEpoch: 3n },
    () => ({ attemptEpoch: 3n, stepIndex: 3 }),
    dependencies("execute"),
  );

  const result = (tools.observe as ExecutableTool).execute({}, { toolCallId: "observe-call" });
  assert.deepEqual(
    (await collect(result)).map((outcome) => (outcome as { status: string }).status),
    ["partial", "completed"],
  );
});
