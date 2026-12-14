import { isAbsolute, relative, resolve, sep } from "node:path";

import type { LocalSessionState } from "@repo/runtime-local/bridge";

import { type Component, truncateToWidth, visibleWidth } from "#tui";

import { safeText } from "../../../core/messages.ts";
import { statusLabels } from "../../../core/settings.ts";
import { theme } from "../theme/theme.ts";
/**
 * Sanitize text for display in a single-line status.
 * Removes newlines, tabs, carriage returns, and other control characters.
 */
function sanitizeStatusText(text: string): string {
  // Replace newlines, tabs, carriage returns with space, then collapse multiple spaces
  return text
    .replace(/[\r\n\t]/g, " ")
    .replace(/ +/g, " ")
    .trim();
}

/**
 * Format token counts for compact footer display.
 */
export function formatTokens(count: number): string {
  if (count < 1000) return count.toString();
  if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1000000) return `${Math.round(count / 1000)}k`;
  if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
  return `${Math.round(count / 1000000)}M`;
}

export function formatCwdForFooter(cwd: string, home: string | undefined): string {
  if (!home) return cwd;

  const resolvedCwd = resolve(cwd);
  const resolvedHome = resolve(home);
  const relativeToHome = relative(resolvedHome, resolvedCwd);
  const isInsideHome =
    relativeToHome === "" ||
    (relativeToHome !== ".." && !relativeToHome.startsWith(`..${sep}`) && !isAbsolute(relativeToHome));

  if (!isInsideHome) return cwd;
  return relativeToHome === "" ? "~" : `~${sep}${relativeToHome}`;
}

const categoryNames = {
  system: "系统提示",
  tools: "工具定义",
  rules: "项目规则",
  skills: "技能",
  mcp: "MCP",
  memory: "记忆",
  conversation: "对话",
};
export function contextLabel({ contextUsage: u }: LocalSessionState) {
  if (!u || u.contextWindow <= 0) return "尚无上下文统计";
  const ratio = u.usedTokens / u.contextWindow;
  const label = "上下文 " + (u.estimated ? "约 " : "") + Math.round(100 * ratio) + "%";
  const filled = Math.max(0, Math.min(20, Math.round(20 * ratio)));
  return [
    label + "  " + u.usedTokens + " / " + u.contextWindow + " tokens",
    "█".repeat(filled) + "░".repeat(20 - filled),
    "自动压缩阈值 " + u.autoCompactAt,
    ...u.categories.map(
      (c) => categoryNames[c.id] + "  " + c.tokens + "  " + ((100 * c.tokens) / u.contextWindow).toFixed(1) + "%",
    ),
    ...(u.compacted ? ["已压缩"] : []),
  ].join("\n");
}

export class FooterComponent implements Component {
  constructor(
    private readonly status: () => LocalSessionState | undefined,
    private readonly modelName: (id: string) => string,
    private readonly getGitBranch: () => string | null | undefined,
  ) {}
  invalidate(): void {}
  render(width: number): string[] {
    const state = this.status();
    if (!state) return [];
    const { contextUsage } = state;
    let pwd = sanitizeStatusText(
      safeText(formatCwdForFooter(state.workspace, process.env.HOME || process.env.USERPROFILE)),
    );
    const branch = this.getGitBranch();
    if (branch) pwd = `${pwd} (${sanitizeStatusText(safeText(branch))})`;
    if (state.title) pwd = `${pwd} • ${sanitizeStatusText(safeText(state.title))}`;
    const statsParts = [];
    if (contextUsage && contextUsage.contextWindow > 0) {
      const { contextWindow, usedTokens, autoCompactAt } = contextUsage;
      const contextPercentValue = (100 * usedTokens) / contextWindow;
      const autoIndicator = autoCompactAt ? " (auto)" : "";
      const display = `${contextPercentValue.toFixed(1)}%/${formatTokens(contextWindow)}${autoIndicator}`;
      if (contextPercentValue > 90) statsParts.push(theme.fg("error", display));
      else if (contextPercentValue > 70) statsParts.push(theme.fg("warning", display));
      else statsParts.push(display);
    }

    const labels = statusLabels(state);
    if (state.status !== "idle") statsParts.push(labels.state);
    statsParts.push(state.authorizationMode === "full-access" ? theme.fg("warning", labels.policy) : labels.policy);
    let statsLeft = statsParts.join(" ");

    // Add model name on the right side, plus thinking level if model supports it
    const modelName = sanitizeStatusText(safeText(this.modelName(state.providerId)));

    let statsLeftWidth = visibleWidth(statsLeft);

    // If statsLeft is too wide, truncate it
    if (statsLeftWidth > width) {
      statsLeft = truncateToWidth(statsLeft, width, "...");
      statsLeftWidth = visibleWidth(statsLeft);
    }

    // Calculate available space for padding (minimum 2 spaces between stats and model)
    const minPadding = 2;

    const thinkingLevel = state.reasoningEffort;
    const rightSide = thinkingLevel === "none" ? `${modelName} • thinking off` : `${modelName} • ${thinkingLevel}`;
    const rightSideWidth = visibleWidth(rightSide);
    const totalNeeded = statsLeftWidth + minPadding + rightSideWidth;

    let statsLine: string;
    if (totalNeeded <= width) {
      // Both fit - add padding to right-align model
      const padding = " ".repeat(width - statsLeftWidth - rightSideWidth);
      statsLine = statsLeft + padding + rightSide;
    } else {
      // Need to truncate right side
      const availableForRight = width - statsLeftWidth - minPadding;
      if (availableForRight > 0) {
        const truncatedRight = truncateToWidth(rightSide, availableForRight, "");
        const truncatedRightWidth = visibleWidth(truncatedRight);
        const padding = " ".repeat(Math.max(0, width - statsLeftWidth - truncatedRightWidth));
        statsLine = statsLeft + padding + truncatedRight;
      } else {
        // Not enough space for right side at all
        statsLine = statsLeft;
      }
    }

    // Apply dim to each part separately. statsLeft may contain color codes (for context %)
    // that end with a reset, which would clear an outer dim wrapper. So we dim the parts
    // before and after the colored section independently.
    const dimStatsLeft = theme.fg("dim", statsLeft);
    const remainder = statsLine.slice(statsLeft.length); // padding + rightSide
    const dimRemainder = theme.fg("dim", remainder);

    const pwdLine = truncateToWidth(theme.fg("dim", pwd), width, theme.fg("dim", "..."));
    const lines = [pwdLine, dimStatsLeft + dimRemainder];

    return lines;
  }
}
