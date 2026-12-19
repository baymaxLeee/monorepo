// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
interface ScreenshotOutput {
  readonly width?: number;
  readonly height?: number;
  readonly imageDataUrl?: string;
  readonly imageOmitted?: "too_large" | "unreadable";
}

const MAX_INLINE_SCREENSHOT_BYTES = 3 * 1024 * 1024;
const PREFIX = "data:image/png;base64,";

export function inlineScreenshot(data: unknown, content: readonly { type: string }[]): ScreenshotOutput {
  const { width, height } = (data ?? {}) as ScreenshotOutput;
  const image = content.find((part) => part.type === "image");
  if (
    !image ||
    !("mimeType" in image) ||
    image.mimeType !== "image/png" ||
    !("data" in image) ||
    typeof image.data !== "string" ||
    !image.data.startsWith("iVBORw0KGgo") ||
    !/^[a-zA-Z0-9+/]+={0,2}$/u.test(image.data)
  ) {
    return { width, height, imageOmitted: "unreadable" };
  }
  if (Buffer.byteLength(image.data, "base64") > MAX_INLINE_SCREENSHOT_BYTES)
    return { width, height, imageOmitted: "too_large" };
  return { width, height, imageDataUrl: PREFIX + image.data };
}

/** Use the SDK's native image part. Never send a path or base64 as text. */
export function screenshotModelOutput(output: unknown) {
  const { imageDataUrl, width, height, imageOmitted } = output as ScreenshotOutput;
  const summary = "Screenshot " + (width ?? "?") + "x" + (height ?? "?") + " captured.";
  if (!imageDataUrl)
    return {
      type: "text" as const,
      value:
        summary +
        " Image " +
        (imageOmitted === "too_large" ? "exceeded 3 MiB" : "was unreadable") +
        ". Read the window using snapshot or get.",
    };
  return {
    type: "content" as const,
    value: [
      { type: "text" as const, text: summary },
      {
        type: "file" as const,
        data: { type: "data" as const, data: imageDataUrl.slice(PREFIX.length) },
        mediaType: "image/png",
      },
    ],
  };
}
