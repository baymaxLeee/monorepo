import type { FilePart, ModelMessage, UIMessage, UserModelMessage } from "ai";

import { estimateModelContextTokens } from "../active-context.js";
import { estimateTextTokens } from "../token-estimate.js";

const COMPACTION_USER_MESSAGE_MAX_TOKENS = 20_000;

// These items use the SDK user role for transport. A copied user prompt may
// contain identical text, so provenance must never be inferred from its body.
const runtimeMessages = new WeakSet<UserModelMessage>();

export function runtimeContextMessage(content: string): UserModelMessage {
  const message: UserModelMessage = { role: "user", content };
  runtimeMessages.add(message);
  return message;
}

export function isUserInput(message: ModelMessage): message is UserModelMessage {
  return message.role === "user" && !runtimeMessages.has(message);
}

export function userTextBudget(): number {
  return COMPACTION_USER_MESSAGE_MAX_TOKENS;
}

type TranscriptMessage = ModelMessage | UIMessage;

function userContent(message: TranscriptMessage): UserModelMessage["content"] | undefined {
  if (message.role !== "user") return;
  if ("content" in message && runtimeMessages.has(message)) return;
  const parts = "parts" in message ? message.parts : message.content;
  if (typeof parts === "string") return parts;
  const content = parts.flatMap((part): Exclude<UserModelMessage["content"], string> => {
    if (part.type === "text") return [{ type: "text" as const, text: part.text }];
    if (part.type !== "file") return [];
    const record = part as unknown as {
      data?: FilePart["data"];
      filename?: string;
      mediaType?: string;
      providerOptions?: FilePart["providerOptions"];
      url?: string;
    };
    let data = record.data;
    if (data === undefined && record.url !== undefined) {
      try {
        data = new URL(record.url);
      } catch {
        return [];
      }
    }
    if (data === undefined) return [];
    return [
      {
        type: "file" as const,
        data,
        filename: record.filename,
        mediaType: record.mediaType ?? "application/octet-stream",
        providerOptions: record.providerOptions,
      },
    ];
  });
  return content.length ? content : undefined;
}

function textCost(content: UserModelMessage["content"]): number {
  if (typeof content === "string" || content.every((part) => part.type === "text"))
    return estimateTextTokens(JSON.stringify({ role: "user", content })) + 64;
  return estimateModelContextTokens([{ role: "user", content }]) + 64;
}

function fitText(original: UserModelMessage["content"], budget: number): UserModelMessage["content"] | undefined {
  if (textCost(original) <= budget) return original;
  const text =
    typeof original === "string"
      ? original
      : original.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
  const withExcerpt = (value: string): UserModelMessage["content"] => {
    if (typeof original === "string") return value;
    let inserted = false;
    const content: Exclude<UserModelMessage["content"], string> = [];
    for (const part of original) {
      if (part.type !== "text") content.push(part);
      else if (!inserted && value.length > 0) {
        inserted = true;
        content.push({ type: "text", text: value });
      }
    }
    return content;
  };
  if (text.length === 0) return undefined;
  function excerpt(length: number): string {
    let head = Math.ceil(length / 2);
    let tail = text.length - Math.floor(length / 2);
    // Keep whole code points on both sides of the omission.
    if (head && /[\uD800-\uDBFF]/u.test(text[head - 1]!)) head--;
    if (tail < text.length && /[\uDC00-\uDFFF]/u.test(text[tail]!)) tail++;
    return text.slice(0, head) + "\n[… truncated]\n" + text.slice(tail);
  }
  let low = 0;
  let high = Math.min(text.length, budget * 2);
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (textCost(withExcerpt(excerpt(middle))) <= budget) low = middle;
    else high = middle - 1;
  }
  if (low > 0) return withExcerpt(excerpt(low));
  const filesOnly = withExcerpt("");
  return textCost(filesOnly) <= budget ? filesOnly : undefined;
}

export function retainUserText<T extends TranscriptMessage>(
  messages: readonly T[],
  end: number,
  budget: number,
  exclude?: ReadonlySet<T>,
) {
  let remaining = budget;
  const selected: UserModelMessage[] = [];
  for (let index = end - 1; index >= 0 && remaining > 0; index--) {
    const source = messages[index]!;
    if (exclude?.has(source)) continue;
    const original = userContent(source);
    if (!original) continue;
    const content = fitText(original, remaining);
    if (!content) break;
    const tokens = textCost(content);
    selected.push({ role: "user", content });
    remaining -= tokens;
    if (content !== original) break;
  }
  return { selected: selected.reverse(), tokens: budget - remaining };
}

/** Builds the only post-compaction model-history shape.
 *
 * Local summaries retain bounded user-authored text before the replacement. Provider-native compaction is already a
 * complete replacement and therefore receives no parallel plaintext history.
 */
export function buildCompactionReplacement<T extends TranscriptMessage>(input: {
  history: readonly T[];
  coveredThrough: number;
  compacted: ModelMessage;
  recent: ModelMessage[];
  inputCapacity: number;
  retainUsers: boolean;
}) {
  const base = [input.compacted, ...input.recent];
  const baseTokens = estimateModelContextTokens(base);
  const retained = input.retainUsers
    ? retainUserText(
        input.history,
        input.coveredThrough,
        Math.min(userTextBudget(), Math.max(0, input.inputCapacity - baseTokens)),
      )
    : { selected: [], tokens: 0 };
  const messages = [...retained.selected, ...base];
  return { messages, retained, tokens: baseTokens + retained.tokens };
}
