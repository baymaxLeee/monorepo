import type { FileData, ProviderOptions, ToolResultOutput } from "@ai-sdk/provider-utils";
import type { StepResult, ToolSet } from "ai";

import type { JsonObject, ModelFileData, ModelToolOutput } from "../protocol/session-events/index.js";
import type { RuntimeProviderCallSettlement } from "../session/execution.js";
import { toJsonObject, toJsonValue } from "../session/machine/call-facts.js";

function base64(data: Exclude<Extract<FileData, { readonly type: "data" }>["data"], string>): string {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  return Buffer.from(bytes).toString("base64");
}

function freezeFileData(data: FileData): ModelFileData {
  switch (data.type) {
    case "data":
      return { type: "data", data: typeof data.data === "string" ? data.data : base64(data.data) };
    case "url":
      return { type: "url", url: data.url.toString() };
    case "reference":
      return { type: "reference", reference: { ...data.reference } };
    case "text":
      return { type: "text", text: data.text };
  }
}

/** Freeze provider-owned metadata before a process restart can change it. */
export function freezeProviderOptions(value: ProviderOptions | undefined): JsonObject | undefined {
  return toJsonObject(value);
}

/**
 * Persist the exact AI SDK model-facing tool output. The business result alone
 * is insufficient because `toModelOutput` can change shape and carry provider
 * metadata or files.
 */
export function freezeToolResultOutput(output: ToolResultOutput): ModelToolOutput {
  const providerOptions = freezeProviderOptions("providerOptions" in output ? output.providerOptions : undefined);
  switch (output.type) {
    case "text":
      return { type: "text", value: output.value, ...(providerOptions && { providerOptions }) };
    case "json":
      return { type: "json", value: toJsonValue(output.value), ...(providerOptions && { providerOptions }) };
    case "execution-denied":
      return { type: "execution-denied", reason: output.reason, ...(providerOptions && { providerOptions }) };
    case "error-text":
      return { type: "error-text", value: output.value, ...(providerOptions && { providerOptions }) };
    case "error-json":
      return { type: "error-json", value: toJsonValue(output.value), ...(providerOptions && { providerOptions }) };
    case "content":
      return {
        type: "content",
        value: output.value.map((part) => {
          const partProviderOptions = freezeProviderOptions(part.providerOptions);
          switch (part.type) {
            case "text":
              return {
                type: "text",
                text: part.text,
                ...(partProviderOptions && { providerOptions: partProviderOptions }),
              };
            case "file":
              return {
                type: "file",
                data: freezeFileData(part.data),
                filename: part.filename,
                mediaType: part.mediaType,
                ...(partProviderOptions && { providerOptions: partProviderOptions }),
              };
            case "file-data":
            case "image-data":
              return {
                type: part.type,
                data: part.data,
                ...(part.type === "file-data" && part.filename !== undefined ? { filename: part.filename } : {}),
                mediaType: part.mediaType,
                ...(partProviderOptions && { providerOptions: partProviderOptions }),
              };
            case "file-url":
              return {
                type: "file-url",
                url: part.url,
                mediaType: part.mediaType,
                ...(partProviderOptions && { providerOptions: partProviderOptions }),
              };
            case "image-url":
              return {
                type: "image-url",
                url: part.url,
                ...(partProviderOptions && { providerOptions: partProviderOptions }),
              };
            case "file-id":
            case "image-file-id":
              return {
                type: part.type,
                fileId: typeof part.fileId === "string" ? part.fileId : { ...part.fileId },
                ...(partProviderOptions && { providerOptions: partProviderOptions }),
              };
            case "file-reference":
            case "image-file-reference":
              return {
                type: part.type,
                providerReference: { ...part.providerReference },
                ...(partProviderOptions && { providerOptions: partProviderOptions }),
              };
            case "custom":
              return {
                type: "custom",
                ...(partProviderOptions && { providerOptions: partProviderOptions }),
              };
          }
        }),
      };
  }
}

export function providerToolSettlements(content: Readonly<StepResult<ToolSet>["content"]>) {
  const settlements = new Map<string, RuntimeProviderCallSettlement>();
  for (const part of content) {
    if ((part.type !== "tool-result" && part.type !== "tool-error") || !part.providerExecuted) continue;
    const resultProviderOptions = freezeProviderOptions(part.providerMetadata);
    if (part.type === "tool-result") {
      settlements.set(part.toolCallId, {
        outcome: "completed",
        output: part.output,
        modelOutput: { type: "json", value: toJsonValue(part.output) },
        resultProviderOptions,
      });
    } else {
      const message = part.error instanceof Error ? part.error.message : String(part.error);
      settlements.set(part.toolCallId, {
        outcome: "failed",
        error: { code: "PROVIDER_TOOL_FAILED", message },
        modelOutput: { type: "error-json", value: part.error instanceof Error ? message : toJsonValue(part.error) },
        resultProviderOptions,
      });
    }
  }
  return settlements;
}
