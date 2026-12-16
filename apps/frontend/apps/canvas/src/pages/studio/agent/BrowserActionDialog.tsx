import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@repo/design-system";
import type { AgentAction } from "@ui-sdk/react/agent";
import { useSyncExternalStore } from "react";

import { canvasNodeProtocol } from "../canvas/graph/nodeProtocol";
import { useStudioStore } from "../store";
import { boardArgs, creatable } from "./actions";
import { type CanvasBridge } from "./bridge";

function describeChange(step: AgentAction, name: (id: string) => string) {
  const { action, args, confirm } = step;
  if (action === "setView") return { effect: confirm, detail: args[0] === "canvas" ? "画布" : "故事板" };
  if (action === "rename") return { effect: confirm, detail: String(args[0]) };
  switch (action) {
    case "selectNodes":
    case "arrangeNodes": {
      const [ids] = boardArgs[action].parse(args);
      return {
        effect: action === "selectNodes" ? "选中并定位以下节点" : "重新排列并保存以下节点的位置",
        detail: ids.map(name).join("、"),
      };
    }
    case "createNode": {
      const [type, x, y, text] = boardArgs.createNode.parse(args);
      return { effect: `在（${x}，${y}）创建${canvasNodeProtocol(creatable[type]).label}节点`, detail: text };
    }
    case "renameNode":
    case "editContent": {
      const [id, , value] = boardArgs[action].parse(args);
      return {
        effect: action === "renameNode" ? `将${name(id)}改名为` : `替换${name(id)}的正文或提示词`,
        detail: value || "（清空内容）",
      };
    }
    case "moveNode": {
      const [id, , x, y] = boardArgs.moveNode.parse(args);
      return { effect: `将${name(id)}移动到（${x}，${y}）` };
    }
    case "deleteNode": {
      const [id] = boardArgs.deleteNode.parse(args);
      return { effect: `删除${name(id)}及其相关连线` };
    }
    case "connectNodes": {
      const [source, target] = boardArgs.connectNodes.parse(args);
      return { effect: `从${name(source)}连接到${name(target)}` };
    }
  }
  return undefined;
}

export function BrowserActionDialog({ bridge }: { bridge: CanvasBridge }) {
  const request = useSyncExternalStore(bridge.subscribe, bridge.browserRequest, bridge.browserRequest);
  const nodes = useStudioStore((state) => state.nodesById);
  const names = new Set<string>();
  const duplicates = new Set<string>();
  if (request) {
    for (const { Name } of nodes.values()) {
      if (names.has(Name)) duplicates.add(Name);
      names.add(Name);
    }
  }
  const change =
    request &&
    describeChange(request.action, (id) => {
      const node = nodes.get(id);
      if (!node?.Name) return `「${id}」`;
      return duplicates.has(node.Name) ? `「${node.Name}」（${id}）` : `「${node.Name}」`;
    });
  return (
    <AlertDialog open={Boolean(request)} onOpenChange={(open) => !open && request?.resolve(false)}>
      <AlertDialogContent data-agent-hidden>
        <AlertDialogHeader>
          <AlertDialogTitle>允许浏览器助手操作画布？</AlertDialogTitle>
          <AlertDialogDescription className="max-h-36 overflow-auto break-words">
            {request?.action.confirm ?? change?.effect}
          </AlertDialogDescription>
          {change?.detail && (
            <p className="max-h-48 overflow-auto whitespace-pre-wrap break-words text-sm">{change.detail}</p>
          )}
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel onClick={() => request?.resolve(false)}>拒绝</AlertDialogCancel>
          <AlertDialogAction disabled={!change} onClick={() => request?.resolve(true)}>
            允许一次
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
