// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
export interface ScreenshotPublication {
  readonly toolCallId: string;
  readonly filename: string;
  readonly bytes: Uint8Array;
}

const MAX_SCREENSHOT_BYTES = 4 * 1024 * 1024;

export function screenshotImage(content: readonly { type: string }[]) {
  const image = content.find((part) => part.type === "image");
  if (
    !image ||
    !("mimeType" in image) ||
    !("data" in image) ||
    typeof image.mimeType !== "string" ||
    !/^image\/(png|jpeg|webp)$/.test(image.mimeType) ||
    typeof image.data !== "string" ||
    !image.data ||
    Buffer.byteLength(image.data, "base64") > MAX_SCREENSHOT_BYTES ||
    !/^[a-zA-Z0-9+/]+={0,2}$/.test(image.data)
  ) {
    throw new Error("Expected a browser screenshot of at most 4 MiB.");
  }
  const bytes = Buffer.from(image.data, "base64");
  const type = image.mimeType;
  const valid =
    type === "image/png"
      ? bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))
      : type === "image/jpeg"
        ? bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
        : bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP";
  if (!valid || bytes.toString("base64") !== image.data) throw new Error("Invalid browser screenshot.");
  return { bytes, mediaType: type };
}
