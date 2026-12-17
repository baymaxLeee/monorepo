import { basename, isAbsolute, relative, resolve, sep } from "node:path";

import { type Component, truncateToWidth, visibleWidth } from "#tui";

import { safeText } from "../../../core/messages.ts";
import type { SessionView } from "../../../core/settings.ts";
import { statusLabels } from "../../../core/settings.ts";
import { policyColors } from "../settings.ts";
import { theme } from "../theme/theme.ts";
import { keyDisplayText } from "./keybinding-hints.ts";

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
  system: "System prompt",
  tools: "Tool definitions",
  rules: "Project rules",
  skills: "Skills",
  mcp: "MCP",
  memory: "Memory",
  conversation: "Conversation",
};
const initialUsage = "0% used";
const initialContext = { full: `Context ${initialUsage}`, compact: "0%", used: "0%", color: "footerUsage" } as const;

export function contextLabel({ contextUsage: u }: SessionView, newChat: boolean) {
  if (!u || u.contextWindow <= 0) return newChat ? initialUsage : "No usage data yet";
  const percent = (100 * u.usedTokens) / u.contextWindow;
  const label = (u.estimated ? "~" : "") + percent.toFixed(1) + "% used";
  const filled = Math.max(0, Math.min(20, Math.round(percent / 5)));
  return [
    label + "  " + u.usedTokens + " / " + u.contextWindow + " tokens",
    "█".repeat(filled) + "░".repeat(20 - filled),
    "Compaction threshold  " + u.autoCompactAt + " tokens",
    ...u.categories.map(
      (c) => categoryNames[c.id] + "  " + c.tokens + "  " + ((100 * c.tokens) / u.contextWindow).toFixed(1) + "%",
    ),
    ...(u.compacted ? ["History compacted"] : []),
  ].join("\n");
}

interface FooterData {
  state: SessionView;
  newChat: boolean;
  model: string;
  modelContextWindow?: number;
  branch: string | null | undefined;
  inset: number;
  quitPending: boolean;
}

const separator = " • ";
const gap = visibleWidth(separator);
function joinGroups(...groups: string[]) {
  return groups.filter(Boolean).join(theme.fg("dim", separator));
}

function workspaceLabel({ state, branch }: FooterData, width: number) {
  if (width <= 0) return "";
  const pwd = sanitizeStatusText(
    safeText(formatCwdForFooter(state.workspace, process.env.HOME || process.env.USERPROFILE)),
  );
  const suffix = branch ? ` (${sanitizeStatusText(safeText(branch))})` : "";
  const project = basename(pwd) || pwd;
  const path = [pwd + suffix, project + suffix, project].find((text) => visibleWidth(text) <= width);
  return path ? theme.fg("footerWorkspace", path) : "";
}

function usageLabels({ state, newChat, modelContextWindow }: FooterData) {
  const usage = state.contextUsage;
  if (!usage || usage.contextWindow <= 0) {
    if (!newChat) return undefined;
    if (!modelContextWindow) return initialContext;
    const capacity = formatTokens(modelContextWindow);
    return { ...initialContext, full: `Context ${capacity} ${initialUsage}`, compact: `${capacity} 0%` };
  }
  const percent = (100 * usage.usedTokens) / usage.contextWindow;
  const used = `${percent.toFixed(1)}%`;
  const capacity = formatTokens(usage.contextWindow);
  const full = `Context ${capacity} used ${used}`;
  const compact = `${capacity} ${used}`;
  const color = percent > 90 ? "error" : percent > 70 ? "warning" : "footerUsage";
  return { full, compact, used, color } as const;
}

function footerLine(data: FooterData, width: number) {
  const { state, quitPending } = data;
  if (quitPending) {
    const key = theme.bold(theme.fg("accent", keyDisplayText("app.clear")));
    const running = state.status === "running";
    const hint =
      theme.fg("muted", "Press ") + key + theme.fg("muted", running ? " again for task options" : " again to exit");
    return visibleWidth(hint) <= width ? hint : key + theme.fg("muted", running ? " menu" : " to exit");
  }

  const labels = statusLabels(state);
  const policy = theme.fg(policyColors[state.authorizationMode], labels.policy);
  const status = labels.state && theme.fg("dim", labels.state);
  const available = width - (status ? visibleWidth(labels.state) + gap : 0);
  if (available <= 0) return status;

  const name = sanitizeStatusText(safeText(data.model));
  const effort = state.reasoningEffort === "none" ? " thinking off" : " " + state.reasoningEffort;
  const model = name + effort;
  const room = available - visibleWidth(labels.policy) - gap;
  // Keep a non-default permission visible even when the model no longer fits.
  if (room < visibleWidth(effort) + 3 && state.authorizationMode === "ask-for-approval") {
    return joinGroups(theme.fg("footerModel", truncateToWidth(model, available, "…")), status);
  }
  if (room <= 0) return status && visibleWidth(labels.policy) > available ? status : joinGroups(policy, status);

  const usage = usageLabels(data);
  const usageRoom = room - visibleWidth(model) - gap;
  const pathRoom = usageRoom - (usage ? visibleWidth(usage.full) + gap : 0);
  let usageText = usage?.full ?? "";
  if (usage && visibleWidth(usage.full) > usageRoom) {
    usageText = visibleWidth(usage.compact) <= usageRoom ? usage.compact : usage.used;
    if (visibleWidth(usageText) > room) return joinGroups(policy, status);
  }
  const modelRoom = room - (usage ? visibleWidth(usageText) + gap : 0);
  const nameRoom = modelRoom - visibleWidth(effort);
  const modelLabel =
    nameRoom >= 3
      ? truncateToWidth(name, nameRoom, "…") + effort
      : modelRoom > 1
        ? truncateToWidth(name, modelRoom, "…")
        : "";
  return joinGroups(
    modelLabel && theme.fg("footerModel", modelLabel),
    policy,
    usage ? theme.fg(usage.color, usageText) : "",
    workspaceLabel(data, pathRoom),
    status,
  );
}

export class FooterComponent implements Component {
  constructor(private readonly read: () => FooterData | { inset: number } | undefined) {}
  invalidate(): void {}
  render(width: number): string[] {
    const data = this.read();
    if (!data) return [];
    const inset = Math.min(data.inset, Math.max(0, width - 1));
    const available = width - inset;
    const pad = " ".repeat(inset);
    const line = "state" in data ? footerLine(data, available) : theme.fg(initialContext.color, initialContext.full);
    return [visibleWidth(line) > available ? truncateToWidth(line, width, "…") : pad + line];
  }
}
