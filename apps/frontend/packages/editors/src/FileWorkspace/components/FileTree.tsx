import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
  DisclosureChevron,
  toast,
} from "@repo/design-system";
import { FileIcon } from "@repo/design-system/file-icon";
import { Input } from "@repo/design-system/shadcn/input";
import { cn } from "@repo/shared";
import { FilePlus, FolderClosed, FolderOpen, FolderPlus, Search, X } from "lucide-react";
import React, { useCallback, useMemo, useRef, useState } from "react";
import { v4 as uuidv4 } from "uuid";

import { ChangeAction, type FileChange, type FileNode } from "../interface";
import { isDescendant, updateTree } from "../utils";

const NODE_BASE = "flex cursor-default items-center text-sm transition-colors";
const TREE_NODE_CLS = "h-8 gap-2 whitespace-nowrap pr-2 text-foreground hover:bg-muted";
const TREE_NODE_ACTIVE = "bg-accent text-accent-foreground hover:bg-accent";
const TREE_NODE_DRAGOVER = "bg-accent ring-1 ring-inset ring-ring";
const NODE_ICON_CLS =
  "mr-1 flex shrink-0 items-center justify-center [&_svg]:size-5 [&_svg]:stroke-2 [&:has(svg.lucide-folder)]:text-[#f3c623] [&:has(svg.lucide-folder-open)]:text-[#f3c623] [&:has(svg.lucide-file-text)]:text-link";
const SEARCH_ITEM_CLS = "h-7 gap-1 whitespace-nowrap px-3 text-foreground hover:bg-muted";
const SEARCH_ITEM_ACTIVE = "bg-accent text-accent-foreground";

function activateTreeNode(event: React.KeyboardEvent, action: () => void): void {
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    action();
  }
}

function buildDirPath(nodeMap: Map<string, FileNode>, node: FileNode): string {
  const parts: string[] = [];
  let cur: FileNode | undefined = node.parent_id ? nodeMap.get(node.parent_id) : undefined;
  while (cur) {
    parts.unshift(cur.name);
    cur = cur.parent_id ? nodeMap.get(cur.parent_id) : undefined;
  }
  return parts.join("/");
}

function highlightMatch(text: string, keyword: string): React.ReactNode {
  const lower = text.toLowerCase();
  const kw = keyword.toLowerCase();
  const idx = lower.indexOf(kw);
  if (idx === -1) {
    return text;
  }
  return (
    <>
      {text.slice(0, idx)}
      <span className="font-semibold text-link">{text.slice(idx, idx + kw.length)}</span>
      {text.slice(idx + kw.length)}
    </>
  );
}

interface FileTreeProps {
  tree: FileNode[];
  nodeMap: Map<string, FileNode>;
  activeFileId: string | null;
  defaultExpandedIds?: Set<string>;
  onSelectFile: (id: string) => void;
  onTreeChange: (tree: FileNode[], change: FileChange) => void;
  readOnly?: boolean;
}

interface MenuTarget {
  targetId: string | null;
  targetType: "file" | "directory";
}

interface InlineInput {
  parent_id: string | null;
  type: "file" | "directory";
  renameId: string | null;
}

export const FileTree: React.FC<FileTreeProps> = ({
  tree,
  nodeMap,
  activeFileId,
  defaultExpandedIds,
  onSelectFile,
  onTreeChange,
  readOnly,
}) => {
  const [expanded, setExpanded] = useState<Set<string>>(() => defaultExpandedIds ?? new Set());
  const [menu, setMenu] = useState<MenuTarget | null>(null);
  const [input, setInput] = useState<InlineInput | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);
  const [nameError, setNameError] = useState<string | null>(null);
  const [searchKeyword, setSearchKeyword] = useState("");
  const [focusedTreeId, setFocusedTreeId] = useState<string | null>(activeFileId);
  const treeRef = useRef<HTMLDivElement>(null);

  const visibleTreeIds = useMemo(() => {
    const ids: string[] = [];
    const visit = (nodes: FileNode[]) => {
      for (const node of nodes) {
        ids.push(node.id);
        if (node.type === "directory" && expanded.has(node.id) && node.children) visit(node.children);
      }
    };
    visit(tree);
    return ids;
  }, [expanded, tree]);

  React.useEffect(() => {
    if (focusedTreeId && visibleTreeIds.includes(focusedTreeId)) return;
    setFocusedTreeId(
      activeFileId && visibleTreeIds.includes(activeFileId) ? activeFileId : (visibleTreeIds[0] ?? null),
    );
  }, [activeFileId, focusedTreeId, visibleTreeIds]);

  const focusTreeNode = useCallback((id: string) => {
    setFocusedTreeId(id);
    requestAnimationFrame(() => {
      treeRef.current?.querySelector<HTMLElement>(`[data-tree-node-id="${CSS.escape(id)}"]`)?.focus();
    });
  }, []);

  const searchResults = useMemo(() => {
    const kw = searchKeyword.trim().toLowerCase();
    if (!kw) {
      return null;
    }
    const results: { node: FileNode; dirPath: string }[] = [];
    for (const [, node] of nodeMap) {
      if (node.type !== "file") {
        continue;
      }
      if (node.name.toLowerCase().includes(kw)) {
        results.push({ node, dirPath: buildDirPath(nodeMap, node) });
      }
    }
    results.sort((a, b) => {
      const aIdx = a.node.name.toLowerCase().indexOf(kw);
      const bIdx = b.node.name.toLowerCase().indexOf(kw);
      if (aIdx !== bIdx) {
        return aIdx - bIdx;
      }
      return a.node.name.localeCompare(b.node.name);
    });
    return results;
  }, [searchKeyword, nodeMap]);
  const dragSrcRef = useRef<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const closeMenu = useCallback(() => setMenu(null), []);

  const toggle = useCallback((id: string) => {
    setExpanded((s) => {
      const n = new Set(s);
      n.has(id) ? n.delete(id) : n.add(id);
      return n;
    });
  }, []);

  const onCtxMenu = useCallback(
    (node?: FileNode) => {
      if (readOnly) {
        return;
      }
      setMenu({
        targetId: node?.id ?? null,
        targetType: node?.type ?? "directory",
      });
    },
    [readOnly],
  );

  const handleDelete = useCallback(
    (id: string) => {
      const result = updateTree(tree, id, (_n, siblings, idx) => {
        const next = [...siblings];
        next.splice(idx, 1);
        return next;
      });
      if (result) {
        onTreeChange(result, { action: ChangeAction.DELETE, id });
      }
      closeMenu();
    },
    [tree, onTreeChange, closeMenu],
  );

  const startCreate = useCallback(
    (parent_id: string | null, type: "file" | "directory") => {
      if (parent_id) {
        setExpanded((s) => new Set(s).add(parent_id));
      }
      setInput({ parent_id, type, renameId: null });
      closeMenu();
      setTimeout(() => inputRef.current?.focus(), 0);
    },
    [closeMenu],
  );

  const startRename = useCallback(
    (id: string) => {
      setInput({ parent_id: null, type: "file", renameId: id });
      closeMenu();
      setTimeout(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      }, 0);
    },
    [closeMenu],
  );

  const hasDuplicateName = useCallback(
    (parent_id: string | null, name: string, excludeId?: string): boolean => {
      const siblings = parent_id ? (nodeMap.get(parent_id)?.children ?? []) : tree;
      return siblings.some((n) => n.name === name && n.id !== excludeId);
    },
    [tree, nodeMap],
  );

  const validateName = useCallback(
    (name: string) => {
      if (!input || !name) {
        setNameError(null);
        return;
      }
      const parent_id = input.renameId ? (nodeMap.get(input.renameId)?.parent_id ?? null) : input.parent_id;
      const excludeId = input.renameId ?? undefined;
      if (hasDuplicateName(parent_id, name, excludeId)) {
        setNameError(`文件或文件夹 ${name} 在此位置已存在，请选择其他名称。`);
      } else {
        setNameError(null);
      }
    },
    [input, nodeMap, hasDuplicateName],
  );

  const commit = useCallback(
    (value: string) => {
      const name = value.trim();
      if (!input || !name) {
        setInput(null);
        setNameError(null);
        return;
      }

      if (input.renameId) {
        const node = nodeMap.get(input.renameId);
        if (hasDuplicateName(node?.parent_id ?? null, name, input.renameId)) {
          return;
        }

        const result = updateTree(tree, input.renameId, (n, siblings, idx) => {
          const copy = [...siblings];
          copy[idx] = { ...n, name };
          return copy;
        });
        if (result) {
          onTreeChange(result, {
            action: ChangeAction.RENAME,
            id: input.renameId,
            name,
          });
        }
      } else {
        if (hasDuplicateName(input.parent_id, name)) {
          return;
        }

        const newNode: FileNode = {
          id: uuidv4().replace(/-/g, ""),
          name,
          type: input.type,
          parent_id: input.parent_id,
          ...(input.type === "directory" ? { children: [] } : {}),
        };
        const change: FileChange = {
          action: ChangeAction.CREATE,
          id: newNode.id,
          parent_id: input.parent_id ?? null,
          name,
          type: input.type,
        };

        if (!input.parent_id) {
          onTreeChange([...tree, newNode], change);
        } else {
          const result = updateTree(tree, input.parent_id, (node, siblings, idx) => {
            const copy = [...siblings];
            copy[idx] = {
              ...node,
              children: [...(node.children ?? []), newNode],
            };
            return copy;
          });
          if (result) {
            onTreeChange(result, change);
          }
        }
        if (newNode.type === "file") {
          onSelectFile(newNode.id);
        }
      }
      setInput(null);
      setNameError(null);
    },
    [input, tree, onTreeChange, onSelectFile, nodeMap, hasDuplicateName],
  );

  const onDragStart = useCallback((e: React.DragEvent, id: string) => {
    dragSrcRef.current = id;
    e.dataTransfer.effectAllowed = "move";
  }, []);

  const onDragOver = useCallback((e: React.DragEvent, node: FileNode) => {
    if (node.type !== "directory") {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = "move";
    setDragOverId(node.id);
  }, []);

  const onDrop = useCallback(
    (e: React.DragEvent, targetId: string | null) => {
      e.preventDefault();
      e.stopPropagation();
      setDragOverId(null);
      const srcId = dragSrcRef.current;
      if (!srcId || srcId === targetId) {
        return;
      }

      if (targetId !== null) {
        const target = nodeMap.get(targetId);
        if (target?.type !== "directory") {
          return;
        }
      }

      const srcParentId = nodeMap.get(srcId)?.parent_id ?? null;
      if (srcParentId === targetId) {
        return;
      }

      const src = nodeMap.get(srcId);
      if (src?.type === "directory" && targetId !== null) {
        if (isDescendant(src, targetId)) {
          return;
        }
      }

      if (src && hasDuplicateName(targetId, src.name, srcId)) {
        toast.add({ type: "warning", title: `目标位置已存在同名文件或文件夹「${src.name}」，无法移动` });
        return;
      }

      let movedNode: FileNode | null = null;
      const afterRemove = updateTree(tree, srcId, (node, siblings, idx) => {
        movedNode = node;
        const next = [...siblings];
        next.splice(idx, 1);
        return next;
      });
      if (!afterRemove || !movedNode) {
        return;
      }

      const change: FileChange = {
        action: ChangeAction.MOVE,
        id: srcId,
        parent_id: targetId,
      };

      if (targetId === null) {
        onTreeChange([...afterRemove, movedNode], change);
        return;
      }

      const result = updateTree(afterRemove, targetId, (node, siblings, idx) => {
        const copy = [...siblings];
        copy[idx] = {
          ...node,
          children: [...(node.children ?? []), movedNode!],
        };
        return copy;
      });
      if (result) {
        setExpanded((s) => new Set(s).add(targetId));
        onTreeChange(result, change);
      }
    },
    [tree, nodeMap, onTreeChange, hasDuplicateName],
  );

  const renderInput = (defaultValue = "") => (
    <div className="relative min-w-0 flex-1">
      <input
        ref={inputRef}
        className={cn(
          "h-6 w-full rounded-sm border bg-background px-1 text-sm text-foreground outline-none",
          nameError ? "border-destructive" : "border-ring",
        )}
        defaultValue={defaultValue}
        onChange={(e) => validateName(e.target.value.trim())}
        onBlur={(e) => {
          if (nameError) {
            setInput(null);
            setNameError(null);
          } else {
            commit(e.target.value);
          }
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !nameError) {
            commit((e.target as HTMLInputElement).value);
          }
          if (e.key === "Escape") {
            setInput(null);
            setNameError(null);
          }
        }}
      />
      {nameError && (
        <div className="absolute inset-x-0 top-full z-10 mt-px break-all border border-destructive bg-popover px-2 py-1 text-xs leading-5 text-destructive">
          {nameError}
        </div>
      )}
    </div>
  );

  const renderNode = (node: FileNode, depth: number) => {
    const isDir = node.type === "directory";
    const isOpen = expanded.has(node.id);
    const isRenaming = input?.renameId === node.id;

    return (
      <div key={node.id}>
        <div
          className={cn(
            NODE_BASE,
            TREE_NODE_CLS,
            node.id === activeFileId && TREE_NODE_ACTIVE,
            dragOverId === node.id && TREE_NODE_DRAGOVER,
          )}
          style={{ paddingLeft: depth * 16 + 8 }}
          role="treeitem"
          tabIndex={focusedTreeId === node.id ? 0 : -1}
          data-tree-node-id={node.id}
          aria-selected={node.id === activeFileId}
          aria-expanded={isDir ? isOpen : undefined}
          onFocus={() => setFocusedTreeId(node.id)}
          onClick={() => {
            setFocusedTreeId(node.id);
            isDir ? toggle(node.id) : onSelectFile(node.id);
          }}
          onKeyDown={(event) => {
            const index = visibleTreeIds.indexOf(node.id);
            const adjacent =
              event.key === "ArrowDown"
                ? visibleTreeIds[index + 1]
                : event.key === "ArrowUp"
                  ? visibleTreeIds[index - 1]
                  : event.key === "Home"
                    ? visibleTreeIds[0]
                    : event.key === "End"
                      ? visibleTreeIds[visibleTreeIds.length - 1]
                      : undefined;
            if (adjacent) {
              event.preventDefault();
              focusTreeNode(adjacent);
              return;
            }
            if (event.key === "ArrowRight" && isDir) {
              event.preventDefault();
              if (!isOpen) toggle(node.id);
              else if (node.children?.[0]) focusTreeNode(node.children[0].id);
              return;
            }
            if (event.key === "ArrowLeft") {
              if (isDir && isOpen) {
                event.preventDefault();
                toggle(node.id);
              } else if (node.parent_id) {
                event.preventDefault();
                focusTreeNode(node.parent_id);
              }
              return;
            }
            activateTreeNode(event, () => (isDir ? toggle(node.id) : onSelectFile(node.id)));
          }}
          onContextMenu={() => onCtxMenu(node)}
          draggable={!readOnly}
          onDragStart={(e) => onDragStart(e, node.id)}
          onDragOver={(e) => onDragOver(e, node)}
          onDrop={isDir ? (e) => onDrop(e, node.id) : undefined}
          onDragLeave={() => setDragOverId(null)}
        >
          {isDir && <DisclosureChevron expanded={isOpen} className="-mr-1 size-3 text-muted-foreground" />}
          <span className={cn(NODE_ICON_CLS, !isDir && "ml-4")}>
            {isDir ? (
              isOpen ? (
                <FolderOpen className="size-4" />
              ) : (
                <FolderClosed className="size-4" />
              )
            ) : (
              <FileIcon filename={node.name} />
            )}
          </span>
          {isRenaming ? (
            renderInput(node.name)
          ) : (
            <span className="min-w-0 overflow-hidden text-ellipsis">{node.name}</span>
          )}
        </div>
        {isDir && isOpen && (
          <>
            {/* biome-ignore lint/a11y/useSemanticElements: ARIA tree groups have no native HTML equivalent */}
            <div
              role="group"
              onDragOver={(e) => onDragOver(e, node)}
              onDrop={(e) => onDrop(e, node.id)}
              onDragLeave={() => setDragOverId(null)}
            >
              {node.children?.map((c) => renderNode(c, depth + 1))}
              {input && !input.renameId && input.parent_id === node.id && (
                <div className={cn(NODE_BASE, TREE_NODE_CLS)} style={{ paddingLeft: (depth + 1) * 16 + 8 }}>
                  <span className={cn(NODE_ICON_CLS, "ml-4")}>
                    {input.type === "directory" ? <FolderClosed className="size-4" /> : <FileIcon filename="" />}
                  </span>
                  {renderInput()}
                </div>
              )}
            </div>
          </>
        )}
      </div>
    );
  };

  return (
    <>
      <div className="flex h-8 shrink-0 items-center justify-between border-b bg-muted/40 px-3">
        <span className="text-sm font-medium leading-5 text-foreground">目录</span>
        {!readOnly && (
          <div className="flex items-center gap-1">
            <button
              type="button"
              className="inline-flex size-6 items-center justify-center rounded-sm bg-transparent text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              onClick={() => startCreate(null, "file")}
              title="新建文件"
            >
              <FilePlus className="size-4 stroke-2" />
            </button>
            <button
              type="button"
              className="inline-flex size-6 items-center justify-center rounded-sm bg-transparent text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              onClick={() => startCreate(null, "directory")}
              title="新建文件夹"
            >
              <FolderPlus className="size-4 stroke-2" />
            </button>
          </div>
        )}
      </div>

      <div className="shrink-0 border-b bg-background px-3 py-3">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            placeholder="搜索"
            value={searchKeyword}
            onChange={(e) => setSearchKeyword(e.target.value)}
            className="h-9 pl-8 pr-7"
          />
          {searchKeyword && (
            <button
              type="button"
              aria-label="清除"
              className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
              onClick={() => setSearchKeyword("")}
            >
              <X className="size-3.5" />
            </button>
          )}
        </div>
      </div>

      <ContextMenu onOpenChange={(open) => !open && closeMenu()}>
        <ContextMenuTrigger
          render={
            <div
              ref={treeRef}
              className="min-h-0 flex-1 select-none overflow-hidden bg-background"
              role={searchResults ? undefined : "tree"}
              onContextMenu={(event) => {
                if (!(event.target instanceof Element) || !event.target.closest("[data-tree-node-id]")) onCtxMenu();
              }}
              onDragOver={(event) => {
                event.preventDefault();
                event.dataTransfer.dropEffect = "move";
              }}
              onDrop={(event) => onDrop(event, null)}
            />
          }
        >
          {searchResults ? (
            <div className="scrollbar-thin h-full overflow-y-auto overflow-x-hidden py-1">
              {searchResults.length === 0 ? (
                <div className="px-3 py-8 text-center text-xs text-muted-foreground">未找到匹配的文件</div>
              ) : (
                searchResults.map(({ node, dirPath }) => (
                  <button
                    key={node.id}
                    type="button"
                    className={cn(
                      NODE_BASE,
                      SEARCH_ITEM_CLS,
                      "w-full text-left",
                      node.id === activeFileId && SEARCH_ITEM_ACTIVE,
                    )}
                    onClick={() => onSelectFile(node.id)}
                  >
                    <span className={NODE_ICON_CLS}>
                      <FileIcon filename={node.name} />
                    </span>
                    <span className="shrink-0 text-sm">{highlightMatch(node.name, searchKeyword.trim())}</span>
                    {dirPath && (
                      <span className="ml-1 overflow-hidden text-ellipsis text-xs text-muted-foreground">
                        {dirPath}
                      </span>
                    )}
                  </button>
                ))
              )}
            </div>
          ) : (
            <div className="scrollbar-thin h-full overflow-y-auto overflow-x-hidden py-1">
              {tree.map((n) => renderNode(n, 0))}
              {input && !input.renameId && !input.parent_id && (
                <div className={cn(NODE_BASE, TREE_NODE_CLS)} style={{ paddingLeft: 8 }}>
                  <span className={cn(NODE_ICON_CLS, "ml-4")}>
                    {input.type === "directory" ? <FolderClosed className="size-4" /> : <FileIcon filename="" />}
                  </span>
                  {renderInput()}
                </div>
              )}
            </div>
          )}
        </ContextMenuTrigger>
        {menu && (
          <ContextMenuContent>
            {menu.targetType === "directory" && (
              <>
                <ContextMenuItem onClick={() => startCreate(menu.targetId, "file")}>新建文件</ContextMenuItem>
                <ContextMenuItem onClick={() => startCreate(menu.targetId, "directory")}>新建文件夹</ContextMenuItem>
              </>
            )}
            {menu.targetId !== null && (
              <>
                <ContextMenuItem onClick={() => startRename(menu.targetId!)}>重命名</ContextMenuItem>
                <ContextMenuItem variant="destructive" onClick={() => handleDelete(menu.targetId!)}>
                  删除
                </ContextMenuItem>
              </>
            )}
          </ContextMenuContent>
        )}
      </ContextMenu>
    </>
  );
};
