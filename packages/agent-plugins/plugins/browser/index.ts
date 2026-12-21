// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import { AGENT_BROWSER_SANDBOX_VERSION } from "@agent-browser/sandbox";

import { instructions } from "./instructions.js";
import { BrowserSession, type BrowserSandbox } from "./lib/browser.js";
import { catalogTool } from "./lib/catalog.js";
import { dialogStatus, respondDialog } from "./lib/dialog.js";
import { inspectView } from "./lib/inspection.js";
import { locate, waitForChange } from "./lib/interaction.js";
import { browserActions } from "./lib/program.js";
import { readElements } from "./lib/reads.js";
import { waitForView } from "./lib/snapshot.js";
import { waitForNewTab } from "./lib/tabs.js";
import toolBack from "./tools/back.js";
import toolCheck from "./tools/check.js";
import toolClick from "./tools/click.js";
import toolClose from "./tools/close.js";
import toolConsole from "./tools/console.js";
import toolDblclick from "./tools/dblclick.js";
import toolDrag from "./tools/drag.js";
import toolErrors from "./tools/errors.js";
import toolEval from "./tools/eval.js";
import toolFill from "./tools/fill.js";
import toolFind from "./tools/find.js";
import toolForward from "./tools/forward.js";
import toolGetAttr from "./tools/get_attr.js";
import toolGetBox from "./tools/get_box.js";
import toolGetCount from "./tools/get_count.js";
import toolGetHtml from "./tools/get_html.js";
import toolGetStyles from "./tools/get_styles.js";
import toolGetText from "./tools/get_text.js";
import toolGetTitle from "./tools/get_title.js";
import toolGetUrl from "./tools/get_url.js";
import toolGetValue from "./tools/get_value.js";
import toolHover from "./tools/hover.js";
import toolNetworkRequests from "./tools/network_requests.js";
import toolOpen from "./tools/open.js";
import toolOpenIsolated from "./tools/open_isolated.js";
import toolPress from "./tools/press.js";
import toolRead from "./tools/read.js";
import toolReload from "./tools/reload.js";
import toolScreenshot from "./tools/screenshot.js";
import toolScroll from "./tools/scroll.js";
import toolSelect from "./tools/select.js";
import toolSnapshot from "./tools/snapshot.js";
import toolTabClose from "./tools/tab_close.js";
import toolTabList from "./tools/tab_list.js";
import toolTabNew from "./tools/tab_new.js";
import toolTabSwitch from "./tools/tab_switch.js";
import toolType from "./tools/type.js";
import toolUncheck from "./tools/uncheck.js";
import toolUpload from "./tools/upload.js";
import toolWaitForLoad from "./tools/wait_for_load.js";
import toolWaitForSelector from "./tools/wait_for_selector.js";
import toolWaitForText from "./tools/wait_for_text.js";
import toolWaitMs from "./tools/wait_ms.js";
export const browserExtension = {
  activate(sandbox: BrowserSandbox, resources: AsyncDisposableStack, signal: AbortSignal) {
    const session = new BrowserSession(sandbox, signal);
    resources.defer(() => session.dispose());
    return session;
  },
  servers: [
    {
      args: ["mcp", "--tools", "all"],
      name: "browser",
      command: "agent-browser",
      version: AGENT_BROWSER_SANDBOX_VERSION,
    },
  ],
  instructions,
  program: browserActions([
    [
      toolSnapshot,
      '{ snapshot: string; refs: Record<string, { name?: string; role: string }>; kind?: "full"|"delta"|"unchanged"; revision?: number; baseRevision?: number; changes?: unknown[]; treeChange?: {startLine:number;deleteCount:number;lines:string[]} }',
    ],
    [locate, "{ selector: string }"],
    [
      inspectView,
      "{ lang:string|null; snapshot:string; elements:{selector:string; role:string; name?:string; box?:{x:number;y:number;width:number;height:number}|null; styles?:Record<string,string>|null}[] }",
    ],
    [dialogStatus, "{hasDialog: boolean; type?:string; message?:string}"],
    [respondDialog, "{accepted:boolean}"],
    [catalogTool("set_viewport", { hiddenArguments: ["scale"] }), "{width:number;height:number}"],
    [
      readElements,
      "({ box?: {x:number;y:number;width:number;height:number}; styles?:Record<string,string>; text?:string; value?:string; checked?:boolean; visible?:boolean; enabled?:boolean } | null)[]",
    ],
    [waitForChange, "{ text: string }"],
    [waitForView, "{ snapshot: string; refs: Record<string, {name?: string; role: string}> }"],
    [toolTabList, "{ tabs: { tabId: string; active: boolean; url: string; title: string }[] }"],
    [toolTabSwitch],
    [waitForNewTab, "{ tabId: string; active: boolean; url: string; title: string }"],
    [catalogTool("wait_for_url")],
    [catalogTool("is_enabled"), "{ enabled: boolean }"],
    [toolReload, "{ url: string }"],
    [toolClick],
    [toolFill],
    [toolType],
    [toolSelect],
    [toolCheck],
    [toolUncheck],
    [toolPress],
    [toolScroll],
    [toolWaitForLoad],
    [toolWaitForSelector],
    [toolWaitForText],
    [catalogTool("is_visible"), "{ visible: boolean }"],
    [catalogTool("is_checked"), "{ checked: boolean }"],
    [toolGetHtml, "{ html: string }"],
    [toolGetText, "{ text: string }"],
    [toolGetTitle, "{ title: string }"],
    [toolGetUrl, "{ url: string }"],
    [toolGetAttr, "{ value: string | null }"],
    [toolGetBox, "{ x: number; y: number; width: number; height: number }"],
    [toolGetCount, "{ count: number }"],
    [toolGetStyles, "{ styles: Record<string, string> }"],
    [toolGetValue, "{ value: string }"],
    [toolFind],
    [toolHover],
    [toolDblclick],
    [toolDrag],
  ]),
  tools: [
    toolBack,
    toolCheck,
    toolClick,
    toolClose,
    toolConsole,
    toolDblclick,
    toolDrag,
    toolErrors,
    toolEval,
    toolFill,
    toolFind,
    toolForward,
    toolGetAttr,
    toolGetBox,
    toolGetCount,
    toolGetHtml,
    toolGetStyles,
    toolGetText,
    toolGetTitle,
    toolGetUrl,
    toolGetValue,
    toolHover,
    toolNetworkRequests,
    toolOpen,
    toolOpenIsolated,
    toolPress,
    toolRead,
    toolReload,
    toolScreenshot,
    toolScroll,
    toolSelect,
    toolSnapshot,
    toolTabClose,
    toolTabList,
    toolTabNew,
    toolTabSwitch,
    toolType,
    toolUncheck,
    toolUpload,
    toolWaitForLoad,
    toolWaitForSelector,
    toolWaitForText,
    toolWaitMs,
  ],
} as const;

export type { BrowserSandbox, BrowserProcess, BrowserTabEvents } from "./lib/browser.js";
export type { ScreenshotPublication } from "./lib/screenshot.js";
