import { AGENT_BROWSER_SANDBOX_VERSION } from "@agent-browser/sandbox";

import { instructions, programInstructions } from "./instructions.js";
import { browserAction } from "./lib/action.js";
import { BrowserSession, type BrowserSandbox } from "./lib/browser.js";
import { catalogTool } from "./lib/catalog.js";
import { dialogStatus, respondDialog } from "./lib/dialog.js";
import { inspectView } from "./lib/inspection.js";
import { locate, waitForChange } from "./lib/interaction.js";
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
  programInstructions,
  tools: [
    browserAction(toolBack),
    browserAction(toolCheck, "shared"),
    browserAction(toolClick, "shared"),
    browserAction(toolClose),
    browserAction(toolConsole),
    browserAction(toolDblclick, "shared"),
    browserAction(toolDrag, "shared"),
    browserAction(toolErrors),
    browserAction(toolEval),
    browserAction(toolFill, "shared"),
    browserAction(toolFind, "shared"),
    browserAction(toolForward),
    browserAction(toolGetAttr, "shared"),
    browserAction(toolGetBox, "shared"),
    browserAction(toolGetCount, "shared"),
    browserAction(toolGetHtml, "shared"),
    browserAction(toolGetStyles, "shared"),
    browserAction(toolGetText, "shared"),
    browserAction(toolGetTitle, "shared"),
    browserAction(toolGetUrl, "shared"),
    browserAction(toolGetValue, "shared"),
    browserAction(toolHover, "shared"),
    browserAction(toolNetworkRequests),
    browserAction(toolOpen),
    browserAction(toolOpenIsolated),
    browserAction(toolPress, "shared"),
    browserAction(toolRead),
    browserAction(toolReload, "shared"),
    toolScreenshot,
    browserAction(toolScroll, "shared"),
    browserAction(toolSelect, "shared"),
    browserAction(toolSnapshot, "shared"),
    browserAction(toolTabClose),
    browserAction(toolTabList, "shared"),
    browserAction(toolTabNew),
    browserAction(toolTabSwitch, "shared"),
    browserAction(toolType, "shared"),
    browserAction(toolUncheck, "shared"),
    browserAction(toolUpload),
    browserAction(toolWaitForLoad, "shared"),
    browserAction(toolWaitForSelector, "shared"),
    browserAction(toolWaitForText, "shared"),
    browserAction(toolWaitMs),
    browserAction(locate, "only"),
    browserAction(inspectView, "only"),
    browserAction(dialogStatus, "only"),
    browserAction(respondDialog, "only"),
    browserAction(catalogTool("set_viewport", { hiddenArguments: ["scale"] }), "only"),
    browserAction(readElements, "only"),
    browserAction(waitForChange, "only"),
    browserAction(waitForView, "only"),
    browserAction(waitForNewTab, "only"),
    browserAction(catalogTool("wait_for_url"), "only"),
    browserAction(catalogTool("is_enabled"), "only"),
    browserAction(catalogTool("is_visible"), "only"),
    browserAction(catalogTool("is_checked"), "only"),
  ],
} as const;

export type { BrowserSandbox, BrowserProcess, BrowserTabEvents } from "./lib/browser.js";
export { BrowserUnavailableError } from "./lib/errors.js";
export type { ScreenshotPublication } from "./lib/screenshot.js";
