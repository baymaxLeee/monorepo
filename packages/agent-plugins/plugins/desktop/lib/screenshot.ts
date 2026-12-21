// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import type { DesktopHost } from "./desktop.js";

const modelPixels = Symbol("modelPixels");
const MAX_MODEL_IMAGE_BYTES = 3 * 1024 * 1024;

export async function publishScreenshot(
  host: DesktopHost,
  data: unknown,
  content: readonly { type: string; mimeType?: unknown; data?: unknown }[],
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const { width, height } = (data ?? {}) as { width?: number; height?: number };
  const image = content.find((part) => part.type === "image");
  if (!image || image.mimeType !== "image/png" || typeof image.data !== "string")
    throw new Error("Missing window screenshot.");
  const bytes = Buffer.from(image.data, "base64");
  if (!bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) || bytes.toString("base64") !== image.data)
    throw new Error("Invalid window screenshot.");
  const file = await host.publishScreenshot(bytes, signal);
  return { width, height, files: [file], ...(bytes.length <= MAX_MODEL_IMAGE_BYTES && { [modelPixels]: image.data }) };
}

// The native helper's private path never leaves the extension. A large PNG
// remains available to the user even if it does not fit in a visual receipt.
export function screenshotModelOutput(output: unknown) {
  const { files, width, height, [modelPixels]: pixels } = output as Awaited<ReturnType<typeof publishScreenshot>>;
  const summary = JSON.stringify({ workspace_path: files[0]!.workspace_path, width, height });
  if (!pixels)
    return {
      type: "text" as const,
      value: summary + "\nPixels exceed 3 MiB. Use snapshot or get and report visual checks as unverified.",
    };
  return {
    type: "content" as const,
    value: [
      { type: "text" as const, text: summary },
      { type: "file" as const, data: { type: "data" as const, data: pixels }, mediaType: "image/png" },
    ],
  };
}
