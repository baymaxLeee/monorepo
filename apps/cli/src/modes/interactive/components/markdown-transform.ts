export interface MarkdownTransformContext {
  messageType: "user" | "assistant" | "assistant-thinking" | "summary" | "custom";
  isStreaming: boolean;
  availableWidth: number;
}
export type MarkdownTransformer = (markdown: string, context: MarkdownTransformContext) => string;

/** Applies Markdown transformers. `isStreaming` is read per transform, so a reused component sees a stream end. */
export function createMarkdownTransform(
  messageType: MarkdownTransformContext["messageType"],
  isStreaming: () => boolean,
  transformers: readonly MarkdownTransformer[],
): (markdown: string, availableWidth: number) => string {
  return (markdown, availableWidth) =>
    applyMarkdownTransformers(markdown, { messageType, isStreaming: isStreaming(), availableWidth }, transformers);
}

function applyMarkdownTransformers(
  markdown: string,
  context: MarkdownTransformContext,
  transformers: readonly MarkdownTransformer[],
): string {
  let transformedMarkdown = markdown;
  for (const transformer of transformers) {
    try {
      const transformed = transformer(transformedMarkdown, context);
      if (typeof transformed === "string") {
        transformedMarkdown = transformed;
      }
    } catch {
      // Keep the current Markdown and continue with the next transformer.
    }
  }
  return transformedMarkdown;
}
