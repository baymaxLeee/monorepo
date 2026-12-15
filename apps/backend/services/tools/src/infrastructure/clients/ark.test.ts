import assert from "node:assert/strict";
import test from "node:test";

import {
  createArkVideoTask,
  generateArkImageUrl,
  seedanceCaps,
  supportsSeedanceReferenceMediaType,
  validateSeedanceReferences,
} from "./ark.js";

test("image generation requests a temporary Ark URL without downloading or persisting the output", async () => {
  const originalFetch = globalThis.fetch;
  let requestUrl = "";
  let requestBody: Record<string, unknown> = {};
  globalThis.fetch = async (input, init) => {
    requestUrl = input instanceof Request ? input.url : input.toString();
    requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return Response.json({ data: [{ url: "https://8.8.4.4/generated.png", output_format: "png" }] });
  };

  try {
    const result = await generateArkImageUrl({
      baseUrl: "https://8.8.8.8/api/v3",
      accessToken: "secret",
      model: "seedream-test",
      prompt: "a clean test image",
      references: ["https://1.1.1.1/reference-a.png", "https://1.0.0.1/reference-b.png"],
      size: "2048x2048",
    });

    assert.equal(requestUrl, "https://8.8.8.8/api/v3/images/generations");
    assert.deepEqual(requestBody, {
      model: "seedream-test",
      prompt: "a clean test image",
      image: ["https://1.1.1.1/reference-a.png", "https://1.0.0.1/reference-b.png"],
      size: "2048x2048",
      output_format: "png",
      response_format: "url",
    });
    assert.deepEqual(result, { url: "https://8.8.4.4/generated.png", outputFormat: "png" });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("video generation sends the complete prompt and ordered multimodal references to Ark", async () => {
  const originalFetch = globalThis.fetch;
  let requestBody: Record<string, unknown> = {};
  globalThis.fetch = async (_input, init) => {
    requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return Response.json({ id: "video-task" });
  };

  try {
    const taskId = await createArkVideoTask({
      baseUrl: "https://8.8.8.8/api/v3",
      accessToken: "secret",
      model: "doubao-seedance-2-5-260628",
      prompt: "Use 图片1 as the character, 视频1 for camera motion, and 音频1 as the soundtrack.",
      references: [
        { type: "image", url: "https://1.1.1.1/reference.png" },
        { type: "video", url: "https://1.0.0.1/reference.mp4" },
        { type: "audio", url: "https://8.8.4.4/reference.mp3" },
      ],
      seconds: 12,
      ratio: "16:9",
      resolution: "1080p",
      generateAudio: true,
    });

    assert.equal(taskId, "video-task");
    assert.deepEqual(requestBody, {
      model: "doubao-seedance-2-5-260628",
      content: [
        {
          type: "text",
          text: "Use 图片1 as the character, 视频1 for camera motion, and 音频1 as the soundtrack.",
        },
        { type: "image_url", image_url: { url: "https://1.1.1.1/reference.png" }, role: "reference_image" },
        { type: "video_url", video_url: { url: "https://1.0.0.1/reference.mp4" }, role: "reference_video" },
        { type: "audio_url", audio_url: { url: "https://8.8.4.4/reference.mp3" }, role: "reference_audio" },
      ],
      ratio: "16:9",
      resolution: "1080p",
      generate_audio: true,
      output_format: "mp4",
      omni_reference_task_type: "reference",
      duration: 12,
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Seedance model generations keep their distinct duration capabilities", () => {
  assert.deepEqual(seedanceCaps("doubao-seedance-2-5-260628"), {
    maxClipSeconds: 30,
    durationField: "duration",
    maxReferenceImages: 30,
    maxReferenceVideos: 10,
    maxReferenceAudios: 10,
    audioOnlyReference: true,
  });
  assert.deepEqual(seedanceCaps("doubao-seedance-2-5-flash-260628"), {
    maxClipSeconds: 30,
    durationField: "duration",
    maxReferenceImages: 10,
    maxReferenceVideos: 5,
    maxReferenceAudios: 5,
    audioOnlyReference: true,
  });
  assert.deepEqual(seedanceCaps("doubao-seedance-2-0-260128"), {
    maxClipSeconds: 15,
    durationField: "duration",
    maxReferenceImages: 9,
    maxReferenceVideos: 3,
    maxReferenceAudios: 3,
    audioOnlyReference: false,
  });
});

test("Seedance multimodal references accept only provider-supported media types", () => {
  for (const mediaType of [
    "image/png",
    "image/jpeg",
    "image/webp",
    "image/bmp",
    "image/tiff",
    "image/gif",
    "image/heic",
    "image/heif",
    "video/mp4",
    "video/quicktime",
    "audio/mpeg",
    "audio/wav",
  ]) {
    assert.equal(supportsSeedanceReferenceMediaType(mediaType), true);
  }
  for (const mediaType of ["image/svg+xml", "video/webm", "audio/flac", "application/pdf"]) {
    assert.equal(supportsSeedanceReferenceMediaType(mediaType), false);
  }
  assert.doesNotThrow(() => validateSeedanceReferences("doubao-seedance-2-5-260628", ["audio/mpeg"]));
  assert.throws(
    () => validateSeedanceReferences("doubao-seedance-2-0-260128", ["audio/mpeg"]),
    /audio-only references/,
  );
  assert.throws(
    () => validateSeedanceReferences("doubao-seedance-2-5-flash-260628", Array(11).fill("image/png")),
    /at most 10 image/,
  );
  assert.throws(
    () => validateSeedanceReferences("doubao-seedance-2-5-260628", ["video\/webm"]),
    /does not support reference media type/,
  );
});
