// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
export interface ScreenshotOutput extends Record<string, unknown> {
  readonly imageDataUrl: string;
}

const MAX_INLINE_SCREENSHOT_BYTES = 4 * 1024 * 1024;

export function inlineScreenshot(
  data: Record<string, unknown>,
  content: readonly { type: string }[],
): ScreenshotOutput {
  const image = content.find((part) => part.type === "image");
  if (
    !image ||
    !("mimeType" in image) ||
    !("data" in image) ||
    typeof image.mimeType !== "string" ||
    !/^image\/(png|jpeg|webp)$/.test(image.mimeType) ||
    typeof image.data !== "string" ||
    !image.data ||
    Buffer.byteLength(image.data, "base64") > MAX_INLINE_SCREENSHOT_BYTES ||
    !/^[a-zA-Z0-9+/]+={0,2}$/.test(image.data)
  ) {
    throw new Error("Expected an inline browser screenshot of at most 4 MiB.");
  }
  const { path: _path, ...output } = data;
  return { ...output, imageDataUrl: "data:" + image.mimeType + ";base64," + image.data };
}
