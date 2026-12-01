import assert from "node:assert/strict";
import test from "node:test";

import { asSchema, type ToolExecutionOptions } from "ai";

import { createMediaToolManifests, generateImagesInputSchema, generateVideoInputSchema } from "./media.js";

const options = { toolCallId: "media-test", messages: [], context: {} } as ToolExecutionOptions<
  Record<string, unknown>
>;

test("media manifests share one deferred durable contract and return one terminal outcome", async () => {
  const manifests = createMediaToolManifests({
    generateImages: async () => ({
      kind: "image",
      images: [
        {
          file_id: "generated.png",
          filename: "generated.png",
          title: "generated.png",
          media_type: "image/png",
          kind: "artifact",
          etag: `"${"a".repeat(32)}"`,
          updated: false,
          size_bytes: 3,
          workspace_path: "generated-media/generated.png",
        },
      ],
      count: 1,
      failed: 0,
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
          terminal: true,
          uiKind: "image-gallery",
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
          terminal: true,
          uiKind: "video",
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
        reference_file_ids: [],
      },
    },
  ]);
  const imageReferences = imageSchema.properties?.reference_file_ids as { maxItems?: number; description?: string };
  const videoReferences = videoSchema.properties?.reference_file_ids as { maxItems?: number; description?: string };
  assert.equal(imageReferences.maxItems, 10);
  assert.match(imageReferences.description ?? "", /user-designated image file handle/);
  assert.equal(videoReferences.maxItems, 50);
  assert.match(videoReferences.description ?? "", /user-designated image, video, or audio/);
  assert.equal(
    generateImagesInputSchema.safeParse({
      prompt: "legacy singular prompt",
      resolution: "2K",
      aspect_ratio: "16:9",
      reference_file_ids: [],
    }).success,
    false,
  );
  assert.equal(
    generateVideoInputSchema.safeParse({
      prompt: "missing explicit audio choice",
      duration_seconds: 5,
      resolution: "720p",
      ratio: "16:9",
      reference_file_ids: [],
    }).success,
    false,
  );

  const execute = manifests[0]!.tool?.execute;
  assert.ok(execute);
  const result = execute(
    { prompts: ["sunset"], resolution: "2K", aspect_ratio: "16:9", reference_file_ids: [] },
    options,
  );
  assert.equal(Boolean(result && typeof result === "object" && Symbol.asyncIterator in result), false);
  assert.equal(((await result) as { status: string }).status, "completed");
});
