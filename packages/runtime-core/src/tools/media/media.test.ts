import assert from "node:assert/strict";
import test from "node:test";

import { asSchema, type ToolExecutionOptions } from "ai";

import { isToolOutcome } from "../core/outcome.js";
import { fileDataParts } from "../publication/artifacts.js";
import {
  createMediaToolManifests,
  generateImagesInputSchema,
  generateVideoInputSchema,
  publishMediaBatch,
} from "./media.js";

const options = { toolCallId: "media-test", messages: [], context: {} } as ToolExecutionOptions<
  Record<string, unknown>
>;

test("media manifests share one deferred durable contract and return one terminal outcome", async () => {
  const manifests = createMediaToolManifests({
    generateImages: async () => ({
      files: [
        {
          file_id: "a".repeat(32),
          filename: "generated.png",
          title: "generated.png",
          media_type: "image/png",
          etag: `"${"a".repeat(32)}"`,
          updated: false,
          size_bytes: 3,
          workspace_path: "generated-media/generated.png",
        },
      ],
    }),
    generateVideo: async () => assert.fail("video adapter must not be called"),
  });

  assert.deepEqual(
    manifests.map(({ name, availability, exposure, policy }) => ({ name, availability, exposure, policy })),
    [
      {
        name: "generate_images",
        availability: "available",
        exposure: "deferred",
        policy: {
          capability: "media",
          effect: "add",
          trust: "closed",
          execution: "durable",
          source: "builtin",
          uiKind: "artifact",
        },
      },
      {
        name: "generate_video",
        availability: "available",
        exposure: "deferred",
        policy: {
          capability: "media",
          effect: "add",
          trust: "closed",
          execution: "durable",
          source: "builtin",
          uiKind: "artifact",
        },
      },
    ],
  );

  const imageSchema = await asSchema(manifests[0]!.tool!.inputSchema).jsonSchema;
  const videoSchema = await asSchema(manifests[1]!.tool!.inputSchema).jsonSchema;
  assert.equal(manifests[0]!.tool!.strict, true);
  assert.equal(manifests[1]!.tool!.strict, true);
  assert.deepEqual(manifests[0]!.tool!.inputExamples, [
    {
      input: {
        prompts: ["A cinematic sunset over the ocean"],
        resolution: "2K",
        aspect_ratio: "16:9",
        reference_paths: [],
      },
    },
  ]);
  const imageReferences = imageSchema.properties?.reference_paths as { maxItems?: number; description?: string };
  const videoReferences = videoSchema.properties?.reference_paths as { maxItems?: number; description?: string };
  assert.equal(imageReferences.maxItems, 10);
  assert.match(imageReferences.description ?? "", /user-designated image workspace path/);
  assert.equal(videoReferences.maxItems, 50);
  assert.match(videoReferences.description ?? "", /user-designated image, video, or audio/);
  assert.equal(
    generateImagesInputSchema.safeParse({
      prompt: "legacy singular prompt",
      resolution: "2K",
      aspect_ratio: "16:9",
      reference_paths: [],
    }).success,
    false,
  );
  assert.equal(
    generateVideoInputSchema.safeParse({
      prompt: "missing explicit audio choice",
      duration_seconds: 5,
      resolution: "720p",
      ratio: "16:9",
      reference_paths: [],
    }).success,
    false,
  );

  const execute = manifests[0]!.tool?.execute;
  assert.ok(execute);
  const result = execute({ prompts: ["sunset"], resolution: "2K", aspect_ratio: "16:9", reference_paths: [] }, options);
  assert.equal(Boolean(result && typeof result === "object" && Symbol.asyncIterator in result), false);
  assert.equal(((await result) as { status: string }).status, "completed");
});

test("a partially generated image batch reports its missing outputs while preserving successful publications", async () => {
  const file = {
    file_id: "a".repeat(32),
    filename: "sunset.png",
    title: "sunset.png",
    media_type: "image/png",
    etag: `"${"a".repeat(32)}"`,
    updated: false,
    size_bytes: 3,
    workspace_path: "generated-media/sunset.png",
  };
  const [image] = createMediaToolManifests({
    generateImages: async () => ({ files: [file] }),
    generateVideo: async () => assert.fail("video should not be called"),
  });
  const tool = image!.tool!;
  const output = await tool.execute!(
    {
      prompts: ["sunset", "ocean"],
      resolution: "2K",
      aspect_ratio: "16:9",
      reference_paths: [],
    },
    options,
  );
  assert.ok(isToolOutcome(output) && output.status === "partial");
  assert.equal(output.error.retryable, false);
  assert.deepEqual(output.error.details, { requested: 2, published: 1 });
  assert.deepEqual(output.data, { files: [file] });
  assert.deepEqual(fileDataParts(output, tool.metadata), [
    {
      type: "data-file",
      id: file.file_id,
      data: {
        file_id: file.file_id,
        filename: file.filename,
        title: file.title,
        media_type: file.media_type,
        etag: file.etag,
        updated: false,
        workspace_path: file.workspace_path,
      },
    },
  ]);
});

test("one deterministic workspace entry per generated image even for colliding provider names", async () => {
  const names: string[] = [];
  const result = await publishMediaBatch(
    ["sunset-2.png", "sunset-2.png", "sunset-2-2.png"],
    async (filename, index) => {
      names.push(filename);
      if (index === 1) throw new Error("second download failed");
      return {
        file_id: String(index).repeat(32),
        title: filename,
        filename,
        size_bytes: 1,
        media_type: "image/png",
        etag: '"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"',
        updated: false,
        workspace_path: "/workspace/" + filename,
      };
    },
  );
  assert.equal(new Set(names).size, 3);
  assert.equal(names[0], "sunset-2.png");
  assert.deepEqual(
    result.files.map((file) => file.filename),
    [names[0], names[2]],
  );
});

test("failure and cancellation drain sibling writes and never return a partial cancellation", async () => {
  const primary = new Error("primary");
  const secondary = new Error("secondary");
  const done: string[] = [];
  const publish = async (filename: string) => {
    if (filename === "first") throw primary;
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    done.push(filename);
    throw secondary;
  };
  await assert.rejects(publishMediaBatch(["first", "second"], publish), (e: unknown) => e === primary);
  assert.deepEqual(done, ["second"]);
  const cancel = new AbortController();
  const operation = publishMediaBatch(["first", "last"], publish, cancel.signal);
  cancel.abort();
  await assert.rejects(operation, { name: "AbortError" });
  assert.deepEqual(done, ["second", "last"]);
  await assert.rejects(publishMediaBatch(["skipped"], publish, cancel.signal), { name: "AbortError" });
  assert.deepEqual(done, ["second", "last"]);
});
