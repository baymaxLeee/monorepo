import { isSummaryMessage, type ModelMessage, type UserModelMessage } from "ai";

import { estimateModelContextTokens } from "../active-context.js";
import type { ContextHistoryItem } from "../history.js";
import { estimateTextTokens } from "../token-estimate.js";

const COMPACTION_USER_MESSAGE_MAX_TOKENS = 20_000;

interface UserTextBudget {
  textTokens: number;
  inputTokens: number;
}

export function userTextBudget(inputCapacity: number): UserTextBudget {
  return { textTokens: COMPACTION_USER_MESSAGE_MAX_TOKENS, inputTokens: Math.max(0, inputCapacity) };
}

function promptText(content: UserModelMessage["content"]): string {
  return typeof content === "string"
    ? content
    : content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
}

/** Only prompt text spends the retention allowance. The whole message must fit the model input. */
function fitText(original: UserModelMessage, budget: UserTextBudget) {
  function fit(content: UserModelMessage["content"]) {
    const textTokens = estimateTextTokens(promptText(content));
    if (textTokens > budget.textTokens) return;
    const message = content === original.content ? original : { ...original, content };
    const inputTokens = estimateModelContextTokens([message]);
    if (inputTokens > budget.inputTokens) return;
    return {
      message,
      remaining: { textTokens: budget.textTokens - textTokens, inputTokens: budget.inputTokens - inputTokens },
    };
  }
  const whole = fit(original.content);
  if (whole) return whole;
  const text = promptText(original.content);
  if (text.length === 0) return undefined;
  const withExcerpt = (length: number): UserModelMessage["content"] =>
    typeof original.content === "string"
      ? excerptText(original.content, length)
      : excerptParts(original.content, length);
  let low = 0;
  let high = Math.min(text.length, budget.textTokens * 2, budget.inputTokens * 2);
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fit(withExcerpt(middle))) low = middle;
    else high = middle - 1;
  }
  return fit(withExcerpt(low));
}

const OMISSION = "\n[… truncated]\n";

function prefixCodePoints(value: string, length: number): string {
  let end = Math.min(value.length, length);
  if (end > 0 && /[\uD800-\uDBFF]/u.test(value[end - 1]!)) end--;
  return value.slice(0, end);
}

function suffixCodePoints(value: string, length: number): string {
  let start = Math.max(0, value.length - length);
  if (start < value.length && /[\uDC00-\uDFFF]/u.test(value[start]!)) start++;
  return value.slice(start);
}

function excerptText(value: string, length: number): string {
  const head = prefixCodePoints(value, Math.ceil(length / 2));
  const tail = suffixCodePoints(value, Math.floor(length / 2));
  return head + OMISSION + tail;
}

function excerptParts(
  original: Exclude<UserModelMessage["content"], string>,
  length: number,
): Exclude<UserModelMessage["content"], string> {
  let headRemaining = Math.ceil(length / 2);
  let tailRemaining = Math.floor(length / 2);
  const heads = new Map<number, string>();
  const tails = new Map<number, string>();
  for (const [index, part] of original.entries()) {
    if (part.type !== "text" || headRemaining === 0) continue;
    const value = prefixCodePoints(part.text, headRemaining);
    heads.set(index, value);
    headRemaining -= value.length;
  }
  for (let index = original.length - 1; index >= 0 && tailRemaining > 0; index--) {
    const part = original[index]!;
    if (part.type !== "text") continue;
    const value = suffixCodePoints(part.text, tailRemaining);
    tails.set(index, value);
    tailRemaining -= value.length;
  }
  let marked = false;
  const content: Exclude<UserModelMessage["content"], string> = [];
  for (const [index, part] of original.entries()) {
    if (part.type !== "text") {
      content.push(part);
      continue;
    }
    const head = heads.get(index) ?? "";
    const tail = tails.get(index) ?? "";
    if (head.length + tail.length >= part.text.length) {
      content.push(part);
      continue;
    }
    const marker = marked ? "" : OMISSION;
    marked = true;
    const value = head + marker + tail;
    if (value) content.push({ ...part, text: value });
  }
  return content;
}

export function retainUserText(messages: readonly ModelMessage[], budget: UserTextBudget) {
  let remaining = budget;
  const selected: UserModelMessage[] = [];
  let truncated = false;
  for (let index = messages.length - 1; index >= 0 && remaining.inputTokens > 0 && remaining.textTokens > 0; index--) {
    const original = messages[index]!;
    if (original.role !== "user" || isSummaryMessage(original)) continue;
    const fitted = fitText(original, remaining);
    if (!fitted) break;
    selected.push(fitted.message);
    remaining = fitted.remaining;
    if (fitted.message !== original) {
      truncated = true;
      break;
    }
  }
  return { selected: selected.reverse(), remaining, truncated };
}

/** Only user-authored text is guaranteed retention. Restore recent native files with the remaining space. */
async function projectRetainedUsers(
  items: readonly ContextHistoryItem[],
  inputCapacity: number,
  hydrate: boolean,
  signal?: AbortSignal,
) {
  let remaining = userTextBudget(inputCapacity);
  // Keep historical file reads bounded by the original recent-message allowance.
  let recentInputTokens = Math.min(remaining.inputTokens, remaining.textTokens);
  const selected: { item: ContextHistoryItem; text: UserModelMessage[]; fileTokens: number; cut?: UserTextBudget }[] =
    [];
  for (let index = items.length - 1; index >= 0 && remaining.inputTokens > 0 && remaining.textTokens > 0; index--) {
    signal?.throwIfAborted();
    const item = items[index]!;
    // Agent mail and host notices can also have the SDK user role.
    if (item.role !== "user" || (item.source !== "user" && item.source !== "history")) continue;
    const messages = (await item.project(false)).filter(
      (message): message is UserModelMessage => message.role === "user" && !isSummaryMessage(message),
    );
    const text = messages.flatMap((message) => {
      if (typeof message.content === "string" || message.content.every((part) => part.type === "text"))
        return [message];
      const content = message.content.filter((part) => part.type === "text");
      return content.length ? [{ ...message, content }] : [];
    });
    const retained = retainUserText(text, remaining);
    if (text.length && !retained.selected.length) break;
    const tokens = estimateModelContextTokens(messages);
    const fileTokens = tokens - estimateModelContextTokens(text);
    const keepFiles = fileTokens > 0 && fileTokens <= recentInputTokens;
    if (text.length || keepFiles)
      selected.push({
        item,
        text: retained.selected,
        fileTokens: keepFiles ? fileTokens : 0,
        cut: retained.truncated ? remaining : undefined,
      });
    remaining = retained.remaining;
    recentInputTokens -= tokens;
    if (retained.truncated || retained.selected.length !== text.length) break;
  }

  // A host can add text such as a workspace path. Account for it only in the
  // model window, without charging the user's prompt allowance a second time.
  const users: ModelMessage[][] = [];
  let spare = remaining.inputTokens;
  for (const { item, text, fileTokens, cut } of selected) {
    signal?.throwIfAborted();
    if (fileTokens > 0 && fileTokens <= spare) {
      const prepared = await item.project(hydrate);
      const candidate = cut ? retainUserText(prepared, cut).selected : prepared;
      const cost = estimateModelContextTokens(candidate) - estimateModelContextTokens(text);
      if (candidate.length && cost <= spare) {
        users.push(candidate);
        spare -= cost;
        continue;
      }
    }
    users.push(text);
  }
  return users.reverse().flat();
}

/** Provider-native compaction is a complete replacement with no parallel plaintext history. */
export async function buildCompactionReplacement(input: {
  history: readonly ContextHistoryItem[];
  compacted: ModelMessage;
  recent: ModelMessage[];
  inputCapacity: number;
  hydrate: boolean;
  signal?: AbortSignal;
}) {
  const base = [input.compacted, ...input.recent];
  const users = isSummaryMessage(input.compacted)
    ? await projectRetainedUsers(
        input.history,
        input.inputCapacity - estimateModelContextTokens(base),
        input.hydrate,
        input.signal,
      )
    : [];
  const messages = [...users, ...base];
  return { messages, tokens: estimateModelContextTokens(messages) };
}
