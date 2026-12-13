import { Plan, PlanContent, PlanHeader, Task, TaskTitle, type WorkflowStatus } from "@repo/ai-elements";

import type { ActiveTodoList } from "./ChatPlanState";

export function ChatTodoListCard({ todos }: Pick<ActiveTodoList, "todos">) {
  const done = todos.filter((item) => item.status === "completed").length;
  const cancelled = todos.filter((item) => item.status === "cancelled").length;
  const failed = todos.filter((item) => item.status === "failed").length;
  const current =
    todos.find((item) => item.status === "running") ??
    todos.find((item) => item.status === "pending") ??
    todos.find((item) => item.status === "failed") ??
    todos.find((item) => item.status === "cancelled");
  const status: WorkflowStatus = failed
    ? "failed"
    : current?.status === "running" || current?.status === "pending"
      ? "running"
      : cancelled
        ? "cancelled"
        : "completed";
  const summary = current?.content ?? "全部任务已完成";
  const progress = [
    `${done}/${todos.length} 已完成`,
    cancelled ? `${cancelled} 已取消` : null,
    failed ? `${failed} 失败` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <Plan defaultOpen={false}>
      <PlanHeader
        className="min-h-9 pointer-coarse:min-h-11"
        title={`计划：${summary}`}
        description={progress}
        status={status}
      />
      <PlanContent className="mt-1 leading-normal">
        {todos.map((item) => (
          <Task key={item.id} status={item.status}>
            <TaskTitle>{item.content}</TaskTitle>
          </Task>
        ))}
      </PlanContent>
    </Plan>
  );
}
