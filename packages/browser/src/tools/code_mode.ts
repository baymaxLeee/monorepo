// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import { randomBytes } from "node:crypto";

import {
  CodeModeBridgeLimitError,
  CodeModeToolError,
  experimental_runCodeMode as runCodeMode,
  type CodeModeToolSet,
} from "@ai-sdk/code-mode";
import type { JSONSchema7 } from "@ai-sdk/provider";
import { jsonSchema } from "ai";
import { z } from "zod";

import { DEADLINE_MS, type BrowserSession, type BrowserToolContext } from "../lib/browser.js";
import { pageContent } from "../lib/catalog.js";
import { ConditionError, DEFAULT_CONDITION_MS } from "../lib/condition.js";
import { pageOperation } from "../lib/operations.js";
import { renderToolSignature } from "../lib/signature.js";
import { tabInfo } from "../lib/tabs.js";

interface Action {
  name: string;
  core: boolean;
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

function guidance(cause: unknown) {
  if (cause instanceof CodeModeBridgeLimitError)
    return "Await each tool in order. Use tools.read_elements to batch independent observations.";
  if (cause instanceof CodeModeToolError) {
    const details = cause.details;
    const method = details && typeof details === "object" && "toolName" in details ? details.toolName : undefined;
    if (method === "eval")
      return "tools.eval is unavailable. Use tools.snapshot, tools.get_text, tools.get_attr, tools.get_box and tools.get_styles for inspection.";
    if (method === "is")
      return "Use (await tools.is_visible({selector})).visible or (await tools.is_checked({selector})).checked.";
    return "Use the methods listed by browser__code_mode or look up a signature with tools.search({query}).";
  }
  return "Await each browser method in order. Use tools.locate for known controls or filter (await tools.inspect_view()).elements. Check for exactly one match before using its selector.";
}

function stepGuidance(cause: unknown, action: Action & { signature: string }) {
  if (cause instanceof ConditionError) return cause.message;
  if (cause instanceof z.ZodError) {
    const usage = "Expected " + action.signature + ".";
    return action.name === "locate"
      ? usage +
          " Use literal strings. For variable labels filter (await tools.inspect_view()).elements by role and name inside js, then require exactly one match before acting."
      : usage;
  }
  if (action.name.startsWith("wait_for_"))
    return "Read a fresh snapshot. Do not repeat the action or wait for guessed content.";
  if (action.name === "snapshot" || action.name === "inspect_view")
    return "Check the current view without a selector. For a known region that appears later use tools.wait_for_selector before a scoped read.";
  if ("selector" in (action.inputSchema.properties ?? {}))
    return "Use a fresh snapshot ref or verify a CSS selector with tools.get_count. For checkboxes use tools.check or tools.uncheck. For covered inputs inspect the visible label.";
  return "";
}

function failure(cause: unknown, steps: readonly string[], message: string, hint: string) {
  // Never copy exceptions, selectors or page data into the trusted error channel.
  const progress = steps.length
    ? `Completed ${steps.length} actions: ${steps.slice(0, 32).join(", ")}${steps.length > 32 ? ", …" : ""}.`
    : "";
  return new Error(
    [message, progress, hint, "Check the current page before repeating any action."].filter(Boolean).join(" "),
    { cause },
  );
}

export function codeMode(actions: readonly [Action, string?][]) {
  const available = actions.map(([action, output = "unknown"]) => {
    const optionalInput =
      (action.effect === "read" || action.name === "reload") && !action.inputSchema.required?.length;
    return {
      ...action,
      core:
        action.core ||
        ["reload", "find", "get_html", "get_count", "is_checked", "is_visible", "is_enabled", "wait_for_url"].includes(
          action.name,
        ),
      optionalInput,
      signature: renderToolSignature(action, output, optionalInput),
      schema: z.fromJSONSchema(action.inputSchema as z.core.JSONSchema.JSONSchema),
    };
  });
  // Discovery is local to this program's allowlist. A search cannot grant new
  // capabilities or start a browser, and is not a step on the page.
  const deferred = available.filter((action) => !action.core);
  const search: CodeModeToolSet[string] = {
    inputSchema: z.object({ query: z.string() }).strict(),
    execute(input) {
      const { query } = input as { query: string };
      const term = query.trim().toLowerCase();
      return deferred
        .filter(({ name, description }) => name.includes(term) || description.toLowerCase().includes(term))
        .map(({ name, description, signature }) => ({ name, description, signature }));
    },
  };
  return {
    name: "code_mode",
    effect: "unknown" as const,
    deferred: false,
    approval: "once" as const,
    description: [
      "Use one js body through verification. If the next control is hidden until a click, include the click, lookup and guarded action together. Return early on ambiguity, unexpected state, a new permission or a required screenshot.",
      'For known paths from a previous visit or memory, use this loop with ALL authorized steps in one call. const path=[["button","Account"],["menuitem","Settings"]]; for(const [role,name] of path) await tools.click(await tools.locate({role,name})); return (await tools.inspect_view()).snapshot;',
      'For an authorized form: await tools.fill({selector:"@e1",text:"example"}); await tools.check({selector:"@e2"}); await tools.click({selector:"@e3"}); return (await tools.wait_for_view({pending:["Saving"]})).snapshot;',
      "Await in order. One JSON return. Failures stop the program even in try/catch. No Promise.all, DOM, eval, fetch, timers, imports or filesystem.",
      "inspect_view includes static text and fresh elements. On large pages scope with selector or filter inside js. measure:true already reads boxes and layout CSS (hyphenated keys) for ALL refs in scope. When html.lang tracks the locale, waitForLang waits for that tag or a subtag (fr matches fr-CA). Verify visible copy too.",
      "wait_for_view returns static text and fresh refs as soon as pending phrases are absent, even on the first read. For a known status selector wait_for_change compares exact texts. Verify outcomes, including failures. Never repeat a submission. Default condition timeoutMs is " +
        DEFAULT_CONDITION_MS +
        ".",
      'Selectors wait for a unique ready target. Use fresh refs or CSS verified with get_count. For a native dropdown use tools.select({selector,by:"label",values:[label]}) directly without clicking options. Double-click editable text itself. Set checkboxes with check/uncheck. For custom toggles use the visible label and verify is_checked.',
      "Use read_elements once for independent checks. Use value for inputs and checked for checkboxes. Absent or ambiguous targets yield null. For absence use get_count. After a change, use one scoped snapshot over per-row calls. The text is .snapshot. For repeated checks use full:true once then delta:true in the same scope. Only full views have refs.",
      "For a delayed tab use const {tabs}=await tools.tab_list(); await tools.click({selector}); const child=await tools.wait_for_new_tab({previous:tabs.map(t=>t.tabId)}); return {child,view:(await tools.snapshot()).snapshot}; Switch back via tools.tab_switch with the original tabId and take a fresh snapshot.",
      ...available.filter((action) => action.core).map((action) => action.signature),
      'For additional methods, await tools.search({query:"hover"}) returns matching {name, description, signature} entries. An empty query lists all additional methods. Call them directly when known: ' +
        deferred.map((action) => action.name).join(", ") +
        ".",
    ].join("\n"),
    inputSchema: {
      type: "object",
      properties: {
        js: {
          type: "string",
          minLength: 1,
          description:
            "One async body. Include the next actions even if their refs are unknown: click, inspect_view, guard the match, act, verify. Return only useful evidence.",
        },
        demonstrate: {
          type: "boolean",
          description:
            "Only for a requested visual walkthrough. Use curved pointer moves, brief target outlines on unstyled controls, eased scrolling and paced typing.",
        },
      },
      required: ["js"],
      additionalProperties: false,
    } satisfies JSONSchema7,
    async execute(
      { js, demonstrate }: Record<string, unknown>,
      session: BrowserSession,
      signal: AbortSignal,
      { reportProgress }: { reportProgress?: (value: unknown) => void },
    ) {
      if (typeof js !== "string" || !js.trim()) throw new Error("Expected a browser program.");
      // Hold the same session queue slot for the whole program. Nested actions
      // use the catalog implementation without acquiring that slot again.
      return session.run(signal, async (ctx) => {
        const end = new AbortController();
        const abortSignal = AbortSignal.any([ctx.abortSignal, end.signal]);
        const steps: string[] = [];
        const openedTabs = new Map<string, { tabId: string; url: string; title: string }>();
        let activeTabId: string | undefined;
        const recordTab = (value: unknown) => {
          const { tabId, title, url, active } = tabInfo.parse(value);
          openedTabs.set(tabId, { tabId, title, url });
          if (active) activeTabId = tabId;
        };
        const tools: CodeModeToolSet = Object.create(null);
        tools.search = search;
        // The SDK permits only one in-flight bridge call here. Drain it before
        // releasing the session even when the program exits without awaiting it.
        let pending: Promise<unknown> | undefined;
        let located: BrowserToolContext["located"];
        for (const action of available) {
          tools[action.name] = {
            inputSchema: jsonSchema(action.inputSchema),
            execute(input, options) {
              const childSignal = options.abortSignal
                ? AbortSignal.any([abortSignal, options.abortSignal])
                : abortSignal;
              const run = async () => {
                childSignal.throwIfAborted();
                // Check the published schema without injecting defaults into the CLI request.
                const args = input === undefined && action.optionalInput ? {} : input;
                action.schema.parse(args);
                const message = (message: string) => {
                  if (!childSignal.aborted) reportProgress?.({ progress: steps.length, message });
                };
                const current =
                  action.name === "wait_for_new_tab"
                    ? "等待新标签页打开"
                    : action.name.startsWith("wait_")
                      ? "等待页面更新"
                      : (activity[action.name] ?? "正在读取页面");
                message(current);
                const context: BrowserToolContext = {
                  located,
                  ready: () => message(current),
                  demonstrate: demonstrate === true,
                  ...ctx,
                  abortSignal: childSignal,
                  waiting: (reason) => message(waiting[reason]),
                  async call(tool, input, signal) {
                    childSignal.throwIfAborted();
                    // Script failures cancel subsequent work, but allow an already
                    // dispatched short read to drain without killing the MCP session.
                    const shortRead =
                      tool === "agent_browser_batch" || (action.effect === "read" && !action.name.startsWith("wait_"));
                    // Native boundaries are validated by the session. Only the final
                    // program boundary belongs in the model response.
                    const { _boundary, ...value } = await ctx.call(tool, input, shortRead ? ctx.abortSignal : signal);
                    // Programs often ignore a click's return value. Surface new pages
                    // even then, without treating their focus at creation as permanent.
                    if (pageOperation(tool, input) === "act") activeTabId = undefined;
                    if (Array.isArray(value.openedTabs)) value.openedTabs.forEach(recordTab);
                    if (tool === "agent_browser_tab_list" && Array.isArray(value.tabs))
                      activeTabId = value.tabs.find((tab) => tab.active)?.tabId;
                    if (tool === "agent_browser_tab_switch" && typeof value.tabId === "string")
                      activeTabId = value.tabId;
                    return value;
                  },
                };
                const data = await action.invoke(args as Record<string, unknown>, context);
                // Temporary browsers follow child tabs natively. An explicit
                // wait confirms the same tab identity there and in personal Chrome.
                if (action.name === "wait_for_new_tab") recordTab(data);
                // A locator can refresh only the immediately following action in this program.
                located = action.name === "locate" ? context.located : undefined;
                steps.push(action.name);
                return data;
              };
              pending = run().catch((cause: unknown) => {
                const hint = stepGuidance(cause, action);
                const error = failure(cause, steps, `Browser step ${steps.length + 1} (${action.name}) failed.`, hint);
                end.abort(error);
                throw error;
              });
              return pending;
            },
          };
        }
        try {
          const result = await runCodeMode({
            js,
            tools,
            toolExecutionOptions: { abortSignal },
            options: { executionPolicy: { timeoutMs: DEADLINE_MS, maxInFlightBridgeRequests: 1 } },
          });
          abortSignal.throwIfAborted();
          if (ctx.selectedTabId) activeTabId = ctx.selectedTabId();
          // A program can combine pages. Its content boundary must be unknown to the program.
          return {
            result: result ?? null,
            steps,
            ...(openedTabs.size ? { openedTabs: [...openedTabs.values()] } : {}),
            ...(activeTabId ? { activeTabId } : {}),
            _boundary: { origin: "unknown", nonce: randomBytes(16).toString("hex") },
          };
        } catch (cause) {
          abortSignal.throwIfAborted();
          throw failure(cause, steps, "Browser program failed.", guidance(cause));
        } finally {
          end.abort();
          await pending?.catch(() => {});
        }
      });
    },
    toModelOutput(output: unknown) {
      return pageContent(output);
    },
  };
}
