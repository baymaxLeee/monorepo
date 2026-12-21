import type { JSONSchema7 } from "@ai-sdk/provider";
import { ToolBlockedError, type RuntimeToolExecutionOptions } from "@repo/runtime-core";

import type { BrowserSession, BrowserToolContext } from "./browser.js";
import { pageContent } from "./catalog.js";
import { ConditionError } from "./condition.js";
interface Action {
  name: string;
  description: string;
  effect: "read" | "unknown";
  inputSchema: JSONSchema7;
  invoke(input: Record<string, unknown>, ctx: BrowserToolContext): Promise<unknown>;
}

const waiting = {
  missing: "等待控件出现",
  disabled: "等待控件启用",
  moving: "等待控件停稳",
  covered: "等待遮挡消失",
  change: "等待内容更新",
};
const activity: Record<string, string> = {
  click: "正在点击",
  dblclick: "正在双击",
  fill: "正在填写",
  type: "正在输入",
  select: "正在选择",
  hover: "正在悬停",
  check: "正在勾选",
  uncheck: "正在取消勾选",
  press: "正在按键",
  drag: "正在拖动",
  scroll: "正在滚动",
  locate: "正在定位控件",
  read_elements: "正在检查控件",
  inspect_view: "正在检查页面文字与布局",
  dialog_status: "正在核对确认框",
  respond_dialog: "正在处理确认框",
  set_viewport: "正在切换视口尺寸",
  reload: "正在刷新页面",
  find: "正在查找控件",
  tab_list: "正在查看任务标签页",
  tab_switch: "正在切换标签页",
};

/** The same action handles direct and nested calls. No lock survives a permission prompt. */
export function browserAction(action: Action, codeMode?: "shared" | "only") {
  const { name, inputSchema, effect, description } = action;
  const paced = ["type", "scroll", "drag", "click", "dblclick"].includes(name);
  return {
    name,
    effect,
    description,
    codeMode,
    inputSchema: paced
      ? {
          ...inputSchema,
          properties: {
            ...inputSchema.properties,
            demonstrate: {
              type: "boolean" as const,
              description: "Pace this action for a requested visual walkthrough.",
            },
          },
        }
      : inputSchema,
    toModelOutput: (output: unknown) => pageContent(output),
    async execute(
      input: Record<string, unknown>,
      session: BrowserSession,
      signal: AbortSignal,
      options: Pick<RuntimeToolExecutionOptions, "parentCallId" | "reportProgress" | "toolCallId">,
    ) {
      const { demonstrate, ...args } = input;
      return session.run(
        signal,
        async (ctx) => {
          const parent = options.parentCallId;
          const operation = name.startsWith("wait_")
            ? name === "wait_for_new_tab"
              ? "等待新标签页打开"
              : "等待页面更新"
            : (activity[name] ?? "正在读取页面");
          const report = (message: string) => {
            if (!ctx.abortSignal.aborted) options.reportProgress?.({ message });
          };
          ctx.demonstrate = paced && demonstrate === true;
          ctx.ready = () => report(operation);
          ctx.waiting = (reason) => report(waiting[reason]);
          if (parent) report(operation);
          try {
            const value = await action.invoke(args, ctx);
            if (parent && value && typeof value === "object" && "_boundary" in value) {
              const { _boundary, ...data } = value;
              return data;
            }
            return value;
          } catch (error) {
            ctx.abortSignal.throwIfAborted();
            if (!parent || error instanceof ToolBlockedError) throw error;
            if (error instanceof ConditionError)
              throw new ToolBlockedError({
                code: "BROWSER_CONDITION",
                source: "browser",
                message: error.message,
                retryable: false,
              });
            throw new Error("Browser action failed. Check the current page before repeating any action.");
          }
        },
        options.parentCallId,
      );
    },
  };
}
