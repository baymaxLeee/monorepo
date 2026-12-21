import assert from "node:assert/strict";
import test from "node:test";

import { createMediaToolManifests } from "@repo/agent-plugins/media";
import { asSchema } from "ai";

import { media, persistGeneratedMediaFile } from "./media.js";

test("generated media downloads into the active sandbox and enters the artifact publisher exactly once", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response(new Uint8Array([1, 2, 3])));
  const calls: string[] = [];
  let written = Buffer.alloc(0);
  const published = {
    file_id: "a".repeat(32),
    filename: "generated.png",
    title: "generated.png",
    media_type: "image/png",
    etag: `"${"b".repeat(32)}"`,
    updated: false,
    workspace_path: "/workspace/generated-media/task/generated.png",
  };
  const sandbox = {
    writeFile: async ({ content }: { content: ReadableStream<Uint8Array> }) => {
      calls.push("writeFile");
      written = Buffer.from(await new Response(content).arrayBuffer());
    },
    save: async (path: string, publication: { toolCallId: string; artifactIndex: number }) => {
      calls.push(`save:${path}:${publication.toolCallId}:${publication.artifactIndex}`);
      return published;
    },
  } as unknown as Parameters<typeof persistGeneratedMediaFile>[0]["sandbox"];

  const result = await persistGeneratedMediaFile({
    sandbox,
    file: { url: "https://ark.example/generated.png", filename: "generated.png", mediaType: "image/png" },
    path: "/workspace/generated-media/task/generated.png",
    toolCallId: "tool-call",
    artifactIndex: 0,
  });

  assert.deepEqual(calls, ["writeFile", "save:/workspace/generated-media/task/generated.png:tool-call:0"]);
  assert.deepEqual(written, Buffer.from([1, 2, 3]));
  assert.deepEqual(result, { ...published, size_bytes: 3 });
});

test("media tools expose fixed-model durable generation with explicit user-confirmed parameters", async () => {
  const manifests = createMediaToolManifests(media.port, media);
  assert.deepEqual(
    manifests.map((manifest) => manifest.name),
    ["generate_images", "generate_video"],
  );
  assert.equal(
    manifests.some((manifest) => manifest.name === "prepare_media_generation"),
    false,
  );
  assert.equal(
    manifests.some((manifest) => manifest.name === "create_video_production"),
    false,
  );

  for (const name of ["generate_images", "generate_video"]) {
    const manifest = manifests.find((candidate) => candidate.name === name);
    assert.equal(manifest?.policy.execution, "durable");
    assert.equal(manifest?.policy.streaming, undefined);
    assert.equal(manifest?.planning.parallelizable, false);
    const description = manifest?.tool?.description;
    assert.equal(typeof description, "string");
    if (typeof description !== "string") throw new Error(`${name} must have a static description`);
    assert.match(description, /returns only after/i);
    assert.match(manifest?.planning.prerequisites?.join("\n") ?? "", /ask_user/i);
    assert.match(manifest?.planning.prerequisites?.join("\n") ?? "", /Run this tool separately/i);
    assert.doesNotMatch(JSON.stringify(manifest), /production_id|confirmation_id/i);
  }

  const imageSchema = await asSchema(manifests[0].tool!.inputSchema).jsonSchema;
  const videoSchema = await asSchema(manifests[1].tool!.inputSchema).jsonSchema;
  assert.deepEqual(imageSchema.required?.sort(), ["aspect_ratio", "prompts", "reference_paths", "resolution"]);
  assert.deepEqual(videoSchema.required?.sort(), [
    "duration_seconds",
    "generate_audio",
    "prompt",
    "ratio",
    "reference_paths",
    "resolution",
  ]);
  assert.equal(JSON.stringify([imageSchema, videoSchema]).includes("provider_id"), false);
  assert.match(manifests[0]?.tool?.description?.toString() ?? "", /Seedream/);
  assert.match(manifests[1]?.tool?.description?.toString() ?? "", /Seedance 2\.5/);
});
