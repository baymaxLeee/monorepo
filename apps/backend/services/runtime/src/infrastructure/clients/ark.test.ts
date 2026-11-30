import assert from "node:assert/strict";
import test from "node:test";

import { seedanceCaps, supportsSeedanceReferenceMediaType, validateSeedanceReferences } from "./ark.js";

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
