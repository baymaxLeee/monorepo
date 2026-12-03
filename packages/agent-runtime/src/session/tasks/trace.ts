import type { SessionView } from "../../protocol/session-projection/tables.js";

export interface DelegatedTaskTrace {
  name: string;
  status: string;
  model: string;
  steps: number;
  tools: Array<{
    id: string;
    name: string;
    label: string;
    status: string;
    input: unknown;
    output: unknown;
    error: string;
  }>;
  report: string;
  error: string;
}

/** Read child activity only through the task relationship in its owning Session. */
export async function readDelegatedTaskTrace(
  parent: SessionView,
  taskId: string,
  readChild: (id: string) => Promise<SessionView | null>,
): Promise<DelegatedTaskTrace | null> {
  const task = parent.tasks[taskId];
  const child = Object.values(parent.childSessions).find((row) => "taskId" in row.owner && row.owner.taskId === taskId);
  if (!task || !child) return null;
  const view = await readChild(child.sessionId);
  if (!view) {
    return {
      name: task.name,
      status: task.outcome ?? "running",
      model: "",
      steps: 0,
      tools: [],
      report: "",
      error: task.error?.message ?? task.reason ?? "",
    };
  }
  const runs = Object.values(view.modelRuns).sort((left, right) => left.introducedAt - right.introducedAt);
  const turn = view.turns[view.session.latestTurnId ?? ""];
  return {
    name: task.name,
    status: task.outcome ?? "running",
    model: runs.at(-1)?.modelId ?? "",
    steps: runs.length,
    tools: Object.values(view.calls)
      .sort((left, right) => left.introducedAt - right.introducedAt)
      .map((call) => ({
        id: call.callId,
        name: call.capability.name,
        label: call.label ?? "",
        status: call.outcome ?? call.status,
        input: call.input ?? null,
        output: call.output ?? null,
        error: call.error?.message ?? call.reason ?? call.inputError?.message ?? "",
      })),
    report: (turn?.reply ?? [])
      .flatMap((id) => {
        const part = view.contentParts[id];
        return part?.kind === "text" && typeof part.value === "string" ? [part.value] : [];
      })
      .join("\n"),
    error: task.error?.message ?? task.reason ?? "",
  };
}
