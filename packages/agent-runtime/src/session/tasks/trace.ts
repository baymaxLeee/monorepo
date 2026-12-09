import {
  projectCallInteractionBinding,
  type RuntimeInteractionPresentationBinding,
} from "../../execution/session-ui-messages.js";
import type { SessionView } from "../../protocol/session-projection/tables.js";

export interface DelegatedTaskTrace {
  name: string;
  status: string;
  model: string;
  steps: number;
  tools: Array<{
    id: string;
    name: string;
    agent: string;
    label: string;
    status: string;
    input: unknown;
    output: unknown;
    error: string;
    interaction?: RuntimeInteractionPresentationBinding;
  }>;
  report: string;
  error: string;
}

type TraceTool = DelegatedTaskTrace["tools"][number];

async function collectTools(
  sessionId: string,
  view: SessionView,
  agent: string,
  readChild: (id: string) => Promise<SessionView | null>,
  visited: Set<string>,
): Promise<TraceTool[]> {
  if (visited.has(sessionId)) throw new Error("Cyclic delegated Session ownership");
  visited.add(sessionId);
  const interactions = new Map(
    Object.values(view.interactions).flatMap((interaction) => {
      const binding = projectCallInteractionBinding(sessionId, view, interaction);
      return binding === undefined ? [] : [[binding.toolCallId, binding] as const];
    }),
  );
  const own = Object.values(view.calls)
    .sort((left, right) => left.introducedAt - right.introducedAt)
    .map(
      (call): TraceTool => ({
        id: call.callId,
        name: call.capability.name,
        agent,
        label: call.label ?? "",
        status: call.outcome ?? call.status,
        input: call.input ?? null,
        output: call.output ?? null,
        error: call.error?.message ?? call.reason ?? call.inputError?.message ?? "",
        ...(interactions.get(call.callId) === undefined ? {} : { interaction: interactions.get(call.callId) }),
      }),
    );
  const descendants: TraceTool[] = [];
  for (const child of Object.values(view.childSessions).sort((left, right) => left.introducedAt - right.introducedAt)) {
    if (!("taskId" in child.owner)) continue;
    const task = view.tasks[child.owner.taskId];
    const childView = await readChild(child.sessionId);
    if (!task || !childView) continue;
    descendants.push(...(await collectTools(child.sessionId, childView, task.name, readChild, visited)));
  }
  visited.delete(sessionId);
  return [...own, ...descendants];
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
  const tools = await collectTools(child.sessionId, view, task.name, readChild, new Set());
  return {
    name: task.name,
    status: task.outcome ?? "running",
    model: runs.at(-1)?.modelId ?? "",
    steps: runs.length,
    tools,
    report: (turn?.reply ?? [])
      .flatMap((id) => {
        const part = view.contentParts[id];
        return part?.kind === "text" && typeof part.value === "string" ? [part.value] : [];
      })
      .join("\n"),
    error: task.error?.message ?? task.reason ?? "",
  };
}
