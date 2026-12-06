import type { LanguageModelV4FunctionTool, LanguageModelV4Prompt, LanguageModelV4ProviderTool } from "@ai-sdk/provider";

import type { ToolSource } from "../tools/core/types.js";
import { INSTRUCTION_SECTION_TAGS } from "./instructions/section-tags.js";

export interface RuntimeTokenUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  cachedInputTokens: number | null;
  reasoningTokens: number | null;
  totalTokens: number | null;
}

export const EMPTY_RUNTIME_TOKEN_USAGE: RuntimeTokenUsage = {
  inputTokens: null,
  outputTokens: null,
  cachedInputTokens: null,
  reasoningTokens: null,
  totalTokens: null,
};

function token(value: unknown): number | null {
  return typeof value === "number" ? value : null;
}

function addToken(left: number | null, right: number | null): number | null {
  return left == null && right == null ? null : (left ?? 0) + (right ?? 0);
}

export function runtimeTokenUsage(value: unknown): RuntimeTokenUsage {
  const source = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const inputDetails = source.inputTokenDetails as { cacheReadTokens?: unknown } | undefined;
  const outputDetails = source.outputTokenDetails as { reasoningTokens?: unknown } | undefined;
  return {
    inputTokens: token(source.inputTokens),
    outputTokens: token(source.outputTokens),
    cachedInputTokens: token(inputDetails?.cacheReadTokens),
    reasoningTokens: token(outputDetails?.reasoningTokens),
    totalTokens: token(source.totalTokens),
  };
}

/** Tokens retained in the next model context after a completed sample.
 * Provider totals can include hidden reasoning that is not replayed. */
export function activeContextTokensFromUsage(usage: RuntimeTokenUsage): number | null {
  if (usage.inputTokens == null) return null;
  return usage.inputTokens + Math.max(0, (usage.outputTokens ?? 0) - (usage.reasoningTokens ?? 0));
}

export function addRuntimeTokenUsage(left: RuntimeTokenUsage, right: RuntimeTokenUsage): RuntimeTokenUsage {
  return {
    inputTokens: addToken(left.inputTokens, right.inputTokens),
    outputTokens: addToken(left.outputTokens, right.outputTokens),
    cachedInputTokens: addToken(left.cachedInputTokens, right.cachedInputTokens),
    reasoningTokens: addToken(left.reasoningTokens, right.reasoningTokens),
    totalTokens: addToken(left.totalTokens, right.totalTokens),
  };
}

export const CONTEXT_CATEGORY_IDS = ["system", "tools", "rules", "skills", "mcp", "memory", "session"] as const;

export type ContextCategoryId = (typeof CONTEXT_CATEGORY_IDS)[number];

export interface ContextCategoryUsage {
  id: ContextCategoryId;
  tokens: number;
}

export interface ContextEstimate {
  categories: ContextCategoryUsage[];
}

export interface SessionContextSnapshot {
  version: 1;
  usedTokens: number;
  inputTokens: number;
  retainedOutputTokens: number;
  breakdownEstimated: true;
  categories: ContextCategoryUsage[];
}

type ProviderTool = LanguageModelV4FunctionTool | LanguageModelV4ProviderTool;

const SYSTEM_TAGS = [
  "model_instructions",
  INSTRUCTION_SECTION_TAGS.identity,
  INSTRUCTION_SECTION_TAGS.environment,
  INSTRUCTION_SECTION_TAGS.executionEnvironment,
];
const RULE_TAGS = [
  INSTRUCTION_SECTION_TAGS.workPolicy,
  INSTRUCTION_SECTION_TAGS.communicationPolicy,
  INSTRUCTION_SECTION_TAGS.authorityPolicy,
  INSTRUCTION_SECTION_TAGS.multiAgentRole,
];
const SKILL_TAGS = [INSTRUCTION_SECTION_TAGS.availableSkills, INSTRUCTION_SECTION_TAGS.activatedSkill];
const MEMORY_TAGS = [INSTRUCTION_SECTION_TAGS.userMemoryData];

function estimateTokens(value: string): number {
  let ascii = 0;
  let nonAscii = 0;
  for (const character of value) {
    if (character.charCodeAt(0) <= 0x7f) ascii += 1;
    else nonAscii += 1;
  }
  return Math.ceil(ascii / 4) + nonAscii;
}

function serialized(value: unknown): string {
  const seen = new WeakSet<object>();
  return (
    JSON.stringify(value, (key, current) => {
      if (key === "providerOptions") return undefined;
      if (current instanceof Uint8Array) return `[binary:${current.byteLength}]`;
      if (current && typeof current === "object") {
        if (seen.has(current)) return "[circular]";
        seen.add(current);
      }
      if (
        typeof current === "string" &&
        current.length > 2_048 &&
        (/^data:[^;]+;base64,/.test(current) || /^[A-Za-z0-9+/=\r\n]+$/.test(current.slice(0, 512)))
      ) {
        return `[binary:${current.length}]`;
      }
      return current;
    }) ?? ""
  );
}

function tagContent(source: string, tags: string[]): string {
  const matches: string[] = [];
  for (const tag of tags) {
    const pattern = new RegExp(`<${tag}(?:\\s[^>]*)?>[\\s\\S]*?<\\/${tag}>`, "g");
    matches.push(...(source.match(pattern) ?? []));
  }
  return matches.join("\n");
}

function emptyTotals(): Record<ContextCategoryId, number> {
  return Object.fromEntries(CONTEXT_CATEGORY_IDS.map((id) => [id, 0])) as Record<ContextCategoryId, number>;
}

function instructionCategories(prompt: LanguageModelV4Prompt): Record<ContextCategoryId, number> {
  const totals = emptyTotals();
  const instructions = prompt
    .filter((message) => message.role === "system")
    .map((message) => message.content)
    .join("\n");
  if (!instructions) return totals;

  const system = tagContent(instructions, SYSTEM_TAGS);
  const rules = tagContent(instructions, RULE_TAGS);
  const skills = tagContent(instructions, SKILL_TAGS);
  const memory = tagContent(instructions, MEMORY_TAGS);
  totals.system = estimateTokens(system);
  totals.rules = estimateTokens(rules);
  totals.skills = estimateTokens(skills);
  totals.memory = estimateTokens(memory);

  const categorized = [system, rules, skills, memory].join("\n");
  totals.system += Math.max(0, estimateTokens(instructions) - estimateTokens(categorized));
  return totals;
}

/** Estimates the active model request by semantic category. Provider usage later
 * replaces the total; this estimate remains the proportional UI breakdown. */
export function estimateSessionContext(input: {
  prompt: LanguageModelV4Prompt;
  tools?: ProviderTool[];
  toolSources: ReadonlyMap<string, ToolSource>;
}): ContextEstimate {
  const totals = instructionCategories(input.prompt);
  const skillSessionParts: unknown[] = [];
  const session = input.prompt
    .filter((message) => message.role !== "system")
    .map((message) => {
      if (!Array.isArray(message.content)) return message;
      return {
        ...message,
        content: message.content.filter((part) => {
          if (!part || typeof part !== "object" || !("toolName" in part)) return true;
          const toolName = part.toolName;
          if (typeof toolName !== "string" || input.toolSources.get(toolName) !== "skill") return true;
          skillSessionParts.push(part);
          return false;
        }),
      };
    });
  totals.session = estimateTokens(serialized(session));
  totals.skills += estimateTokens(serialized(skillSessionParts));

  for (const tool of input.tools ?? []) {
    const name = "name" in tool ? tool.name : "";
    const source = input.toolSources.get(name) ?? "builtin";
    const tokens = estimateTokens(serialized(tool));
    if (source === "mcp") totals.mcp += tokens;
    else if (source === "skill") totals.skills += tokens;
    else totals.tools += tokens;
  }

  return { categories: CONTEXT_CATEGORY_IDS.map((id) => ({ id, tokens: totals[id] })) };
}

/** Combines the provider's latest active-context usage with the estimated
 * category split. Output reasoning is excluded because it is not replayed. */
export function finalizeSessionContext(
  estimate: ContextEstimate | undefined,
  usage: RuntimeTokenUsage,
): SessionContextSnapshot | null {
  if (!estimate) return null;
  const estimatedInput = estimate.categories.reduce((sum, item) => sum + item.tokens, 0);
  const inputTokens = usage.inputTokens != null && usage.inputTokens > 0 ? usage.inputTokens : estimatedInput;
  const retainedOutputTokens = Math.max(0, (usage.outputTokens ?? 0) - (usage.reasoningTokens ?? 0));
  const scaled = estimate.categories.map((category) => ({ ...category }));

  if (estimatedInput > inputTokens && estimatedInput > 0) {
    for (const category of scaled) category.tokens = Math.floor((category.tokens * inputTokens) / estimatedInput);
  }
  const scaledInput = scaled.reduce((sum, item) => sum + item.tokens, 0);
  const session = scaled.find((item) => item.id === "session")!;
  session.tokens += inputTokens - scaledInput + retainedOutputTokens;

  return {
    version: 1,
    usedTokens: inputTokens + retainedOutputTokens,
    inputTokens,
    retainedOutputTokens,
    breakdownEstimated: true,
    categories: scaled.filter((category) => category.tokens > 0),
  };
}

/** Rebases the last category split onto the active-context count used by the
 * compaction decision. This is an estimated transient snapshot: newly returned
 * tool content is attributed to the session category. */
export function rebaseSessionContextSnapshot(
  previous: SessionContextSnapshot | undefined,
  activeContextTokens: number,
): SessionContextSnapshot {
  return finalizeSessionContext(
    { categories: previous?.categories ?? [{ id: "session", tokens: 0 }] },
    { ...EMPTY_RUNTIME_TOKEN_USAGE, inputTokens: Math.max(0, activeContextTokens) },
  )!;
}

/** Validates a persisted model-context snapshot at its journal boundary. */
export function parseSessionContextSnapshot(value: unknown): SessionContextSnapshot | null {
  if (!value || typeof value !== "object") return null;
  const snapshot = value as Partial<SessionContextSnapshot>;
  if (
    snapshot.version !== 1 ||
    typeof snapshot.usedTokens !== "number" ||
    !Number.isFinite(snapshot.usedTokens) ||
    snapshot.usedTokens < 0 ||
    typeof snapshot.inputTokens !== "number" ||
    !Number.isFinite(snapshot.inputTokens) ||
    snapshot.inputTokens < 0 ||
    typeof snapshot.retainedOutputTokens !== "number" ||
    !Number.isFinite(snapshot.retainedOutputTokens) ||
    snapshot.retainedOutputTokens < 0 ||
    !Array.isArray(snapshot.categories)
  ) {
    return null;
  }
  const categories = snapshot.categories.filter((category): category is ContextCategoryUsage =>
    Boolean(
      category &&
      typeof category === "object" &&
      CONTEXT_CATEGORY_IDS.includes(category.id) &&
      typeof category.tokens === "number" &&
      Number.isFinite(category.tokens) &&
      category.tokens >= 0,
    ),
  );
  return categories.length === snapshot.categories.length
    ? ({ ...snapshot, breakdownEstimated: true, categories } as SessionContextSnapshot)
    : null;
}
