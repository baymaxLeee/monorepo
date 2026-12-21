// Adapted from Vercel, Inc. under Apache-2.0. See LICENSE and NOTICE.
import { instructions } from "./instructions.js";
import { DesktopSession, type DesktopHost, DESKTOP_VERSION, CALL_DEADLINE_MS } from "./lib/desktop.js";
import toolCheck from "./tools/check.js";
import toolClear from "./tools/clear.js";
import toolClick from "./tools/click.js";
import toolClipboardClear from "./tools/clipboard_clear.js";
import toolClipboardGet from "./tools/clipboard_get.js";
import toolClipboardSet from "./tools/clipboard_set.js";
import toolCloseApp from "./tools/close_app.js";
import toolCollapse from "./tools/collapse.js";
import toolDoubleClick from "./tools/double_click.js";
import toolDrag from "./tools/drag.js";
import toolExpand from "./tools/expand.js";
import toolFind from "./tools/find.js";
import toolFocus from "./tools/focus.js";
import toolFocusWindow from "./tools/focus_window.js";
import toolGet from "./tools/get.js";
import toolHover from "./tools/hover.js";
import toolIs from "./tools/is.js";
import toolLaunch from "./tools/launch.js";
import toolListApps from "./tools/list_apps.js";
import toolListDisplays from "./tools/list_displays.js";
import toolListSurfaces from "./tools/list_surfaces.js";
import toolListWindows from "./tools/list_windows.js";
import toolMaximize from "./tools/maximize.js";
import toolMinimize from "./tools/minimize.js";
import toolMouseClick from "./tools/mouse_click.js";
import toolMouseMove from "./tools/mouse_move.js";
import toolMouseWheel from "./tools/mouse_wheel.js";
import toolMoveWindow from "./tools/move_window.js";
import toolPress from "./tools/press.js";
import toolResizeWindow from "./tools/resize_window.js";
import toolRestore from "./tools/restore.js";
import toolRightClick from "./tools/right_click.js";
import toolScreenshot from "./tools/screenshot.js";
import toolScroll from "./tools/scroll.js";
import toolScrollTo from "./tools/scroll_to.js";
import toolSelect from "./tools/select.js";
import toolSequence from "./tools/sequence.js";
import toolSetValue from "./tools/set_value.js";
import toolSnapshot from "./tools/snapshot.js";
import toolStatus from "./tools/status.js";
import toolToggle from "./tools/toggle.js";
import toolTripleClick from "./tools/triple_click.js";
import toolType from "./tools/type.js";
import toolUncheck from "./tools/uncheck.js";
import toolWait from "./tools/wait.js";

export const desktopExtension = {
  servers: [{ args: ["--headed", "mcp"], name: "desktop", command: "agent-desktop", version: DESKTOP_VERSION }],
  instructions,
  activate(host: DesktopHost, resources: AsyncDisposableStack, signal: AbortSignal) {
    const session = new DesktopSession(host, signal);
    resources.defer(() => session.dispose());
    return session;
  },
  program: {
    tools: ["status", "snapshot", "find", "get", "is", "sequence"],
    timeoutMs: CALL_DEADLINE_MS,
    guide:
      "Stay in the requested app and window. Use sequence only for known buttons in one stable window. Stop on uncertainty. Return only the requested observations.",
  },
  tools: [
    toolCheck,
    toolClear,
    toolClick,
    toolClipboardClear,
    toolClipboardGet,
    toolClipboardSet,
    toolCloseApp,
    toolCollapse,
    toolDoubleClick,
    toolDrag,
    toolExpand,
    toolFind,
    toolFocus,
    toolFocusWindow,
    toolGet,
    toolHover,
    toolIs,
    toolLaunch,
    toolListApps,
    toolListDisplays,
    toolListSurfaces,
    toolListWindows,
    toolMaximize,
    toolMinimize,
    toolMouseClick,
    toolMouseMove,
    toolMouseWheel,
    toolMoveWindow,
    toolPress,
    toolResizeWindow,
    toolRestore,
    toolRightClick,
    toolScreenshot,
    toolScroll,
    toolScrollTo,
    toolSelect,
    toolSequence,
    toolSetValue,
    toolSnapshot,
    toolStatus,
    toolToggle,
    toolTripleClick,
    toolType,
    toolUncheck,
    toolWait,
  ],
} as const;
