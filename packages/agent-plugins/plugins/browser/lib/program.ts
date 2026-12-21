// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import { randomBytes } from "node:crypto";

import type { JSONSchema7 } from "@ai-sdk/provider";
import { z } from "zod";

import { DEADLINE_MS, type BrowserSession, type BrowserToolContext } from "./browser.js";
import { pageContent } from "./catalog.js";
import { ConditionError, DEFAULT_CONDITION_MS } from "./condition.js";
import { pageOperation } from "./operations.js";
import { renderToolSignature } from "./signature.js";
import { tabInfo } from "./tabs.js";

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
  const code = cause instanceof Error && "code" in cause ? cause.code : undefined;
  if (code === "CODE_MODE_BRIDGE_LIMIT")
    return "Await each tool in order. Use tools.read_elements to batch independent observations.";
  if (code === "CODE_MODE_TOOL_ERROR" && cause instanceof Error && "details" in cause) {
    const details = cause.details;
    const method = details && typeof details === "object" && "toolName" in details ? details.toolName : undefined;
    if (method === "eval")
      return "tools.eval is unavailable. Use tools.snapshot, tools.get_text, tools.get_attr, tools.get_box and tools.get_styles for inspection.";
    if (method === "is")
      return "Use (await tools.is_visible({selector})).visible or (await tools.is_checked({selector})).checked.";
    return "Use the methods listed by code_mode or look up a signature with tools.search({query}).";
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

class BrowserStepError extends Error {}

function failure(cause: unknown, steps: readonly string[], message: string, hint: string) {
  // Never copy exceptions, selectors or page data into the trusted error channel.
  const progress = steps.length
    ? `Completed ${steps.length} actions: ${steps.slice(0, 32).join(", ")}${steps.length > 32 ? ", …" : ""}.`
    : "";
  return new BrowserStepError(
    [message, progress, hint, "Check the current page before repeating any action."].filter(Boolean).join(" "),
    { cause },
  );
}

type Methods = Record<string, (input: unknown, signal: AbortSignal) => Promise<unknown>>;

export function browserActions(actions: readonly [Action, string?][]) {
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
    };
  });
  // Discovery is local to this program's allowlist. A search cannot grant new
  // capabilities or start a browser, and is not a step on the page.
  const deferred = available.filter((action) => !action.core);
  const searchInput = z.strictObject({ query: z.string() });
  const search = async (input: unknown) => {
    const { query } = input as z.infer<typeof searchInput>;
    const term = query.trim().toLowerCase();
    return deferred
      .filter(({ name, description }) => name.includes(term) || description.toLowerCase().includes(term))
      .map(({ name, description, signature }) => ({ name, description, signature }));
  };
  return {
    timeoutMs: DEADLINE_MS,
    methods: [
      ...available.map(({ name, effect, inputSchema, optionalInput }) => ({
        name,
        effect,
        inputSchema,
        optionalInput,
      })),
      {
        name: "search",
        effect: "read" as const,
        inputSchema: z.toJSONSchema(searchInput, { target: "draft-7" }) as JSONSchema7,
      },
    ],
    guide: [
      "Run a predictable browser interaction and verify it in one async js body. Stop for ambiguity, unexpected state, new consent or a screenshot. Never repeat an uncertain submission.",
      "Await calls in order. Failure stops the program even in try/catch. No Promise.all, DOM, eval, fetch, timers, imports or filesystem.",
      "Include predictable next actions even for hidden controls. After each change locate afresh, act and verify. Return one JSON result with only relevant evidence and next controls.",
      "tools.locate requires literal role and full name. For variable labels filter (await tools.inspect_view()).elements inside js. Require one match. Use fresh refs or CSS verified with get_count.",
      'Selectors wait for readiness. For native dropdowns use tools.select({selector,by:"label",values:[label]}) directly. Double-click editable text itself. Use check/uncheck for checkboxes. For custom toggles click the visible label and verify is_checked.',
      "inspect_view includes static text and elements. Scope large pages by selector. measure:true reads boxes and layout CSS (hyphenated keys) for all scoped refs. waitForLang matches html.lang or a subtag.",
      "Batch independent checks with read_elements (value for inputs, checked for checkboxes). Null can mean absent or ambiguous. Check absence with get_count. For repeated snapshots use full:true then delta:true in the same scope. Only full views have refs.",
      "wait_for_view may return immediately if pending text is absent. Verify the outcome separately. wait_for_change compares exact status text. Default condition timeoutMs is " +
        DEFAULT_CONDITION_MS +
        ". Never sleep or poll. Verify an observed outcome, not an input value or networkidle. Reload only on request.",
      "Check openedTabs and activeTabId even when the URL is unchanged. Before an action that opens a delayed tab, save const {tabs}=await tools.tab_list(). After the action await tools.wait_for_new_tab({previous:tabs.map(t=>t.tabId)}). Switch back with the original tabId and refresh refs.",
      ...available.filter((action) => action.core).map((action) => action.signature),
      'For additional methods, await tools.search({query:"hover"}) returns matching {name, description, signature} entries. An empty query lists all additional methods. Call them directly when known: ' +
        deferred.map((action) => action.name).join(", ") +
        ".",
    ].join("\n"),
    optionsSchema: {
      type: "object",
      properties: {
        demonstrate: {
          type: "boolean",
          description:
            "Only for a requested visual walkthrough. Use curved pointer moves, brief target outlines on unstyled controls, eased scrolling and paced typing.",
        },
      },
      additionalProperties: false,
    } satisfies JSONSchema7,
    async withTools(
      session: BrowserSession,
      { demonstrate }: Record<string, unknown>,
      signal: AbortSignal,
      { reportProgress }: { reportProgress?: (value: unknown) => void },
      run: (methods: Methods, signal: AbortSignal) => Promise<unknown>,
    ) {
      // Hold the same session queue slot for the whole program. Nested actions
      // use the catalog implementation without acquiring that slot again.
      return session.run(signal, async (ctx) => {
        const steps: string[] = [];
        const openedTabs = new Map<string, { tabId: string; url: string; title: string }>();
        let activeTabId: string | undefined;
        const recordTab = (value: unknown) => {
          const { tabId, title, url, active } = tabInfo.parse(value);
          openedTabs.set(tabId, { tabId, title, url });
          if (active) activeTabId = tabId;
        };
        const methods: Methods = { search };
        let located: BrowserToolContext["located"];
        for (const action of available) {
          methods[action.name] = async (args, childSignal) => {
            try {
              childSignal.throwIfAborted();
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
                  if (tool === "agent_browser_tab_switch" && typeof value.tabId === "string") activeTabId = value.tabId;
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
            } catch (cause) {
              throw failure(
                cause,
                steps,
                "Browser step " + (steps.length + 1) + " (" + action.name + ") failed.",
                stepGuidance(cause, action),
              );
            }
          };
        }
        try {
          const result = await run(methods, ctx.abortSignal);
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
          ctx.abortSignal.throwIfAborted();
          if (cause instanceof BrowserStepError) throw cause;
          if (cause instanceof Error && "method" in cause && cause.cause instanceof z.ZodError) {
            const action = available.find((a) => a.name === cause.method);
            if (action)
              throw failure(cause, steps, "Invalid input for " + action.name + ".", stepGuidance(cause.cause, action));
          }
          throw failure(cause, steps, "Browser program failed.", guidance(cause));
        }
      });
    },
    toModelOutput(output: unknown) {
      return pageContent(output);
    },
  };
}
