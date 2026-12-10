import { tool, type FlexibleSchema, type ToolExecutionOptions } from "ai";
import { z } from "zod";

import { TASK_INTERRUPT_TOOL_NAME, TASK_WAIT_TOOL_NAME } from "../../protocol/task-tools.js";
import { defineAgentTool } from "../core/manifest.js";

export interface AgentTaskSummary {
  readonly taskId: string;
  readonly name: string;
  readonly status: "working" | "idle" | "ended";
  readonly childSessionId?: string;
}

export interface AgentToolPort<CONTEXT extends Record<string, unknown>> {
  spawn(
    input: {
      readonly callId: string;
      readonly taskName: string;
      readonly message: string;
      readonly forkTurns: "none" | "all";
      readonly context: CONTEXT;
    },
    signal?: AbortSignal,
  ): Promise<{ readonly taskId: string; readonly childSessionId: string; readonly name: string }>;
  send(
    input: {
      readonly callId: string;
      readonly target: string;
      readonly message: string;
      readonly mode: "queue" | "follow-up";
      readonly context: CONTEXT;
    },
    signal?: AbortSignal,
  ): Promise<{ readonly taskId: string; readonly status: "queued" | "triggered" }>;
  wait(
    input: {
      readonly callId: string;
      readonly timeoutMs?: number;
      readonly context: CONTEXT;
    },
    signal?: AbortSignal,
  ): Promise<{
    readonly status: "activity" | "input" | "timeout";
    readonly tasks: readonly AgentTaskSummary[];
  }>;
  interrupt(
    input: { readonly callId: string; readonly target: string; readonly context: CONTEXT },
    signal?: AbortSignal,
  ): Promise<{ readonly taskId: string; readonly status: "interrupted" | "idle" | "ended" }>;
  list(
    input: { readonly context: CONTEXT },
    signal?: AbortSignal,
  ): Promise<{ readonly tasks: readonly AgentTaskSummary[] }>;
}

const target = z.string().min(1).max(256).describe("Task id or stable task name returned by spawn_agent.");

function taskListText(tasks: readonly AgentTaskSummary[]): string {
  if (tasks.length === 0) return "No delegated tasks.";
  return tasks.map((task) => `${task.name} (${task.taskId}): ${task.status}`).join("\n");
}

export function createAgentToolManifests<CONTEXT extends Record<string, unknown> = Record<string, never>>(binding: {
  readonly port: AgentToolPort<CONTEXT>;
  readonly contextSchema?: FlexibleSchema<CONTEXT>;
}) {
  const { contextSchema, port } = binding;
  const withContext = contextSchema === undefined ? {} : { contextSchema };
  return [
    defineAgentTool(
      "spawn_agent",
      tool({
        description:
          'Start one independent delegated task in a durable ChildSession and return immediately after it accepts the request. The child uses the same Runtime Kernel and inherits the parent Host\'s available tools, workspace, permissions, provider capabilities, plugins and skills. With fork_turns="none" the child receives no surrounding parent conversation, so the assignment must contain everything needed; fork_turns="all" imports the selected parent Turn history. Call this tool multiple times in the same step to start independent work concurrently. The result arrives later; use wait_agent only when the current reply actually depends on it.',
        inputSchema: z.object({
          task_name: z
            .string()
            .min(1)
            .max(128)
            .regex(/^[a-zA-Z0-9_-]+$/)
            .describe("Stable short name for the delegated task."),
          message: z.string().min(1).max(12_000).describe("Bounded, self-contained assignment for the child."),
          fork_turns: z
            .enum(["none", "all"])
            .default("none")
            .describe("Whether the child receives the parent Session's selected Turn history."),
        }),
        ...withContext,
        execute: async (input, options: ToolExecutionOptions<CONTEXT>) => {
          options.abortSignal?.throwIfAborted();
          return port.spawn(
            {
              callId: options.toolCallId,
              context: options.context,
              forkTurns: input.fork_turns,
              message: input.message,
              taskName: input.task_name,
            },
            options.abortSignal,
          );
        },
        toModelOutput: ({ output }) => ({
          type: "text",
          value: `Started task ${output.taskId} (${output.name}). Its result will arrive separately.`,
        }),
      }),
      {
        capability: "delegation",
        effect: "add",
        execution: "durable",
        trust: "closed",
        uiKind: "subagent",
      },
      {
        summary: "Start one durable child task without waiting for its result.",
        parallelizable: true,
        constraints: [
          "Start independent tasks with separate calls in the same model step.",
          "Treat the child as a complete peer agent, not a research-only worker.",
          "The receipt completes the spawn call. The child reports separately.",
        ],
      },
    ),
    defineAgentTool(
      "send_message",
      tool({
        description:
          "Send ordinary mailbox input to a running child task, or use target parent to report progress or ask a question. A running child consumes ordinary mail at its next safe model boundary. This does not intentionally start a new Turn; use followup_task after a child becomes idle.",
        inputSchema: z.object({ target, message: z.string().min(1).max(12_000) }),
        ...withContext,
        execute: (input, options: ToolExecutionOptions<CONTEXT>) =>
          port.send(
            {
              callId: options.toolCallId,
              context: options.context,
              message: input.message,
              mode: "queue",
              target: input.target,
            },
            options.abortSignal,
          ),
        toModelOutput: ({ output }) => ({
          type: "text",
          value: `Queued message for task ${output.taskId}.`,
        }),
      }),
      {
        capability: "delegation",
        effect: "update",
        execution: "durable",
        trust: "closed",
        uiKind: "subagent",
      },
      { summary: "Send ordinary mailbox input to a running child or its parent." },
    ),
    defineAgentTool(
      "followup_task",
      tool({
        description:
          "Give an idle child task another assignment using its existing ChildSession and full conversation history. This resumes the durable task and starts a new child Turn. Use send_message for supplemental input while the child is still running.",
        inputSchema: z.object({ target, message: z.string().min(1).max(12_000) }),
        ...withContext,
        execute: (input, options: ToolExecutionOptions<CONTEXT>) =>
          port.send(
            {
              callId: options.toolCallId,
              context: options.context,
              message: input.message,
              mode: "follow-up",
              target: input.target,
            },
            options.abortSignal,
          ),
        toModelOutput: ({ output }) => ({
          type: "text",
          value: `Triggered follow-up for task ${output.taskId}.`,
        }),
      }),
      {
        capability: "delegation",
        effect: "update",
        execution: "durable",
        trust: "closed",
        uiKind: "subagent",
      },
      { summary: "Start a new Turn for an idle child task in its existing ChildSession." },
    ),
    defineAgentTool(
      TASK_WAIT_TOOL_NAME,
      tool({
        description:
          "Wait until delegated-task activity, new user input, or timeout. This never cancels a task; use it only when you cannot usefully reply before a result arrives.",
        inputSchema: z.object({
          timeout_ms: z.number().int().min(1_000).max(3_600_000).optional(),
        }),
        ...withContext,
        execute: (input, options: ToolExecutionOptions<CONTEXT>) =>
          port.wait(
            {
              callId: options.toolCallId,
              context: options.context,
              ...(input.timeout_ms === undefined ? {} : { timeoutMs: input.timeout_ms }),
            },
            options.abortSignal,
          ),
        toModelOutput: ({ output }) => ({
          type: "text",
          value: `${output.status === "input" ? "Wait interrupted by new input." : output.status === "timeout" ? "Wait timed out." : "Task activity arrived."}\n${taskListText(output.tasks)}`,
        }),
      }),
      {
        capability: "delegation",
        effect: "read",
        execution: "durable",
        trust: "closed",
        uiKind: "subagent",
      },
      { summary: "Explicitly wait for task activity without stopping background work." },
    ),
    defineAgentTool(
      TASK_INTERRUPT_TOOL_NAME,
      tool({
        description:
          "Interrupt the current work of one child task. The child Session remains addressable unless its lifecycle has ended.",
        inputSchema: z.object({ target }),
        ...withContext,
        execute: (input, options: ToolExecutionOptions<CONTEXT>) =>
          port.interrupt(
            { callId: options.toolCallId, context: options.context, target: input.target },
            options.abortSignal,
          ),
        toModelOutput: ({ output }) => ({
          type: "text",
          value: `Task ${output.taskId}: ${output.status}.`,
        }),
      }),
      {
        capability: "delegation",
        effect: "update",
        execution: "durable",
        trust: "closed",
        uiKind: "subagent",
      },
      { summary: "Interrupt one child task's current work." },
    ),
    defineAgentTool(
      "list_agents",
      tool({
        description: "List this Session's durable child tasks and their current activity state.",
        inputSchema: z.object({}),
        ...withContext,
        execute: (_input, options: ToolExecutionOptions<CONTEXT>) =>
          port.list({ context: options.context }, options.abortSignal),
        toModelOutput: ({ output }) => ({ type: "text", value: taskListText(output.tasks) }),
      }),
      {
        capability: "delegation",
        effect: "read",
        execution: "durable",
        trust: "closed",
        uiKind: "subagent",
      },
      { summary: "List durable child task status." },
    ),
  ];
}
