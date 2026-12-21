// Both the public catalog and tab routing use these classifications.
export const OBSERVATIONS = new Set([
  "snapshot",
  "screenshot",
  "get_attr",
  "get_box",
  "get_count",
  "get_html",
  "get_styles",
  "get_text",
  "get_title",
  "get_url",
  "get_value",
  "is_checked",
  "is_enabled",
  "is_visible",
  "tab_list",
  "wait_ms",
  "wait_for_load",
  "wait_for_selector",
  "wait_for_text",
  "wait_for_url",
]);
export const PREFIX = "agent_browser_";

export const interactions = new Set([
  "click",
  "dblclick",
  "hover",
  "drag",
  "fill",
  "type",
  "check",
  "uncheck",
  "select",
]);

// Preparatory reads and highlights belong to the upcoming action. They must
// neither reset its opener nor carry a selector through an unexpected switch.
export function pageOperation(tool: string, args: Record<string, unknown>) {
  const name = tool.slice(PREFIX.length);
  if (name === "batch" || name === "highlight") return "prepare";
  if (OBSERVATIONS.has(name) || name === "read" || (name === "find" && (!args.action || args.action === "text")))
    return "read";
  return "act";
}
