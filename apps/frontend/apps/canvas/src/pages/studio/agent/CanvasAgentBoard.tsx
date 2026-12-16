import { definePrimitive } from "@ui-sdk/core";
import { createParts } from "@ui-sdk/react/primitive";
import { useMemo, type ReactNode, type Ref } from "react";

import { canvasnode } from "@/domain";

import {
  contentPatch,
  editableContent,
  isDeletedReferenceNode,
  isEditableNode,
} from "../canvas/graph/canvasNodeHelpers";
import type { CanvasFlowNode, ContentPatch } from "../canvas/graph/canvasNodeTypes";
import { canvasNodeProtocol } from "../canvas/graph/nodeProtocol";
import { validateCanvasNodeName } from "../domain/canvasNodeNames";
import { useStudioStore, useStudioStoreApi } from "../store";
import { boardArgs, creatable, signatures } from "./actions";
import { idleAction, studioAction } from "./studioAction";

type BoardNode = canvasnode.CanvasNode;
function describeNode(node: BoardNode) {
  return {
    id: node.NodeID,
    revision: node.Revision,
    name: node.Name,
    type: canvasNodeProtocol(node.Type).label,
    x: node.Position.PositionX,
    y: node.Position.PositionY,
    inputs: node.IncomingEdges.map(({ SourceNodeID, TargetPort }) => ({ source: SourceNodeID, port: TargetPort })),
    status: node.Status,
    busy: Boolean(node.ActiveTaskRunID),
    deleted: isDeletedReferenceNode(node),
    content: isEditableNode(node.Type) ? editableContent(node) : undefined,
    output: node.SelectedOutputText,
  };
}

type BoardActions = {
  select: (ids: Set<string>) => void;
  create: (
    type: canvasnode.CanvasNodeType,
    position: { x: number; y: number },
    text?: string,
  ) => Promise<BoardNode | undefined>;
  patch: (item: BoardNode, patch: ContentPatch) => Promise<BoardNode>;
  remove: (item: BoardNode) => Promise<boolean>;
  move: (item: BoardNode, position: { x: number; y: number }) => Promise<boolean>;
  connect: (source: BoardNode, target: BoardNode) => Promise<boolean>;
  arrange: (ids: Set<string>) => Promise<boolean>;
};

type BoardOptions = {
  nodes: ReturnType<typeof describeNode>[];
  selected: string[];
  editing: string;
  disabled: boolean;
  findNode: (id: string) => BoardNode | undefined;
  commands: BoardActions;
};
const boardState = ({ nodes, selected, editing, disabled }: BoardOptions) => ({
  nodes,
  selected,
  editing,
  disabled,
  signatures,
});
const board = definePrimitive({
  name: "canvas-board",
  options: {
    nodes: "value",
    selected: "value",
    editing: "string",
    disabled: "boolean",
    findNode: "action",
    commands: "value",
  },
  state: (options: BoardOptions) => ({ ...boardState(options), ...idleAction }),
  sync: boardState,
  controlled: ["nodes", "selected", "editing", "signatures"],
  agent: { actions: Object.keys(signatures) },
  api: ({ options, store }) => {
    function current() {
      const state = options();
      if (state.disabled) throw new Error("画布暂不可操作");
      return state;
    }
    function node(nodeId: string, expected?: number) {
      const item = current().findNode(nodeId);
      if (!item || isDeletedReferenceNode(item)) throw new Error("节点不可用，请重新读取画布");
      if (expected !== undefined && item.Revision !== expected) throw new Error("节点已变化，请重新读取画布");
      return item;
    }
    function targets(input: unknown[]) {
      const [list] = boardArgs.selectNodes.parse(input);
      return new Set(list.map((key) => node(key).NodeID));
    }
    return {
      selectNodes: studioAction(store, (...args: unknown[]) => {
        const selected = targets(args);
        current().commands.select(selected);
        return [...selected];
      }),
      createNode: studioAction(store, async (...args: unknown[]) => {
        const [type, x, y, text] = boardArgs.createNode.parse(args);
        const created = await current().commands.create(creatable[type], { x, y }, text);
        if (!created) throw new Error("未能创建节点，请检查模型配置和画布状态");
      }),
      renameNode: studioAction(store, async (...args: unknown[]) => {
        const [key, version, name] = boardArgs.renameNode.parse(args);
        const item = node(key, version);
        const error = validateCanvasNodeName(name);
        if (error) throw new Error(error);
        if (item.Type === canvasnode.CanvasNodeType.STORYBOARD_DRAFT) throw new Error("分镜草稿不可改名");
        if (item.Name !== name) await current().commands.patch(item, { Name: name });
      }),
      editContent: studioAction(store, async (...args: unknown[]) => {
        const [key, version, content] = boardArgs.editContent.parse(args);
        const item = node(key, version);
        if (!isEditableNode(item.Type) || item.ActiveTaskRunID) throw new Error("当前节点不可编辑");
        if (editableContent(item) !== content) await current().commands.patch(item, contentPatch(item, content));
      }),
      moveNode: studioAction(store, async (...args: unknown[]) => {
        const [key, version, x, y] = boardArgs.moveNode.parse(args);
        const item = node(key, version);
        if (!(await current().commands.move(item, { x, y }))) throw new Error("节点移动未完成");
      }),
      deleteNode: studioAction(store, async (...args: unknown[]) => {
        const [key, version] = boardArgs.deleteNode.parse(args);
        const item = node(key, version);
        if (item.Type === canvasnode.CanvasNodeType.STORYBOARD_DRAFT || item.ActiveTaskRunID)
          throw new Error("不能删除分镜草稿或生成中的节点");
        if (!(await current().commands.remove(item))) throw new Error("节点删除未完成");
      }),
      connectNodes: studioAction(store, async (...args: unknown[]) => {
        const [source, target] = boardArgs.connectNodes.parse(args);
        if (source === target || !(await current().commands.connect(node(source), node(target))))
          throw new Error("节点连接未完成");
      }),
      arrangeNodes: studioAction(store, async (...args: unknown[]) => {
        const selected = targets(args);
        if (!(await current().commands.arrange(selected))) throw new Error("未能整理节点布局");
      }),
    };
  },
  slots: (slot) => ({ root: slot({}) }),
});
const { Root } = createParts(board, { root: "div" });

export function CanvasAgentBoard({
  flowNodes,
  editing,
  commands,
  children,
  className,
  ref,
}: {
  flowNodes: CanvasFlowNode[];
  editing: string;
  commands: BoardActions;
  children: ReactNode;
  className?: string;
  ref?: Ref<HTMLDivElement>;
}) {
  const store = useStudioStoreApi();
  const graph = useStudioStore((state) => state.nodes);
  const disabled = useStudioStore(
    (state) => !state.graphLoaded || state.studioView !== "canvas" || state.studioViewChanging,
  );
  const nodes = useMemo(() => graph.map(describeNode), [graph]);
  const selected = useMemo(() => flowNodes.filter((node) => node.selected).map((node) => node.id), [flowNodes]);
  return (
    <Root
      ref={ref}
      className={className}
      aria-label="当前画布"
      nodes={nodes}
      selected={selected}
      editing={editing}
      disabled={disabled}
      findNode={(key) => store.getState().nodesById.get(key)}
      commands={commands}
    >
      {children}
    </Root>
  );
}
