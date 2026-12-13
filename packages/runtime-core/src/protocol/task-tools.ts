export const TASK_WAIT_TOOL_NAME = "wait_agent";
export const TASK_INTERRUPT_TOOL_NAME = "interrupt_agent";

export function taskToolKind(name: string): "control" | "tool" {
  return name === TASK_WAIT_TOOL_NAME || name === TASK_INTERRUPT_TOOL_NAME ? "control" : "tool";
}
