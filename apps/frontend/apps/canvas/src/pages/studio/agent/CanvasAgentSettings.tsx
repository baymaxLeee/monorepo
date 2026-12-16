import { Badge, Button } from "@repo/design-system";
import { ChevronDownIcon, SlidersHorizontalIcon } from "lucide-react";
import { useId, useState } from "react";

import { useStudioStore } from "../store";
import { type CanvasPermissionMode, type CanvasBridge, useBridgeState, webMCPAvailable } from "./bridge";

export function CanvasAgentSettings({ bridge }: { bridge: CanvasBridge }) {
  const { mode, shareSelection } = useBridgeState(bridge);
  const [open, setOpen] = useState(false);
  const panel = useId();
  const count = useStudioStore((state) => state.nodes.length);
  const view = useStudioStore((state) => state.studioView);

  return (
    <div className="flex min-h-0 max-h-[55%] shrink-0 flex-col border-b">
      <Button
        data-agent-hidden
        variant="ghost"
        className="w-full shrink-0 justify-start rounded-none px-4"
        aria-expanded={open}
        aria-controls={panel}
        onClick={() => setOpen(!open)}
      >
        <SlidersHorizontalIcon />
        画布操作
        <span className="ml-auto text-muted-foreground">
          {mode === "confirm" ? "每次确认" : mode === "allow" ? "自动定位" : "只读"}
        </span>
        <ChevronDownIcon className={open ? "rotate-180" : undefined} />
      </Button>
      <div id={panel} hidden={!open} className="min-h-0 overflow-y-auto bg-muted/20 p-3">
        <section data-agent-hidden className="space-y-3 px-1 pb-1">
          <div className="flex items-center justify-between gap-2">
            <label className="text-sm font-medium" htmlFor="canvas-permission">
              页面操作权限
            </label>
            <Badge variant="outline">{webMCPAvailable() ? "支持浏览器助手" : "仅应用内助手"}</Badge>
          </div>
          <select
            id="canvas-permission"
            className="h-9 w-full rounded-md border bg-background px-3 text-sm"
            value={mode}
            onChange={(event) => bridge.setMode(event.target.value as CanvasPermissionMode)}
          >
            <option value="confirm">每次确认</option>
            <option value="allow">自动允许选中和定位</option>
            <option value="read-only">只读</option>
          </select>
          {view === "canvas" && (
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={shareSelection}
                onChange={(event) => bridge.setShareSelection(event.target.checked)}
              />
              下一条消息附上选中节点的 ID
            </label>
          )}
          <p className="mt-2 text-xs text-muted-foreground">
            {view === "canvas"
              ? `助手可读取当前画布的 ${count} 个节点及连线。`
              : "可让助手切换到画布，或修改当前分镜名称。"}
            {mode === "read-only" ? "当前只允许读取。" : "写入画布前会逐次确认。"}
          </p>
        </section>
      </div>
    </div>
  );
}
