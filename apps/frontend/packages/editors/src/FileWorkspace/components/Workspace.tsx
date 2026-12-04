import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@repo/design-system";
import { cn } from "@repo/shared";
import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from "react";

import {
  ChangeAction,
  type FileChange,
  type FileNode,
  type FileTab,
  type FileWorkspaceProps,
  type FileWorkspaceRef,
} from "../interface";
import { applyFileChange, buildNodeMap, cloneTree, diffTree, isFileContentPending, patchNode } from "../utils";
import { EditorPanel } from "./EditorPanel";
import { FileTree } from "./FileTree";

export const FileWorkspace = forwardRef<FileWorkspaceRef, FileWorkspaceProps>(
  (
    {
      value,
      defaultValue,
      defaultSelectedFileId,
      onLoadContent,
      onChange,
      height = "100%",
      readOnly = false,
      className,
      style,
      codeEditorProps,
    },
    ref,
  ) => {
    const initialValue = value ?? defaultValue ?? [];
    const [tree, setTree] = useState<FileNode[]>(initialValue);
    const [activeFileId, setActiveFileId] = useState<string | null>(null);
    const [tabs, setTabs] = useState<FileTab[]>([]);
    const [loadingIds, setLoadingIds] = useState<Set<string>>(() => new Set());
    const [fileTreeKey, setFileTreeKey] = useState(0);

    const nodeMapRef = useRef(buildNodeMap(initialValue));
    const baselineRef = useRef<FileNode[]>(cloneTree(initialValue));
    const treeRef = useRef(tree);
    treeRef.current = tree;

    const loadPromisesRef = useRef(new Map<string, Promise<void>>());
    const workspaceGenerationRef = useRef(0);

    const activeFile = activeFileId ? (nodeMapRef.current.get(activeFileId) ?? null) : null;

    const computeExpandedIds = useCallback((map: Map<string, FileNode>, selectedId?: string | null) => {
      if (!selectedId) {
        return undefined;
      }
      const ids = new Set<string>();
      let cur = map.get(selectedId);
      while (cur?.parent_id) {
        ids.add(cur.parent_id);
        cur = map.get(cur.parent_id);
      }
      return ids;
    }, []);

    const defaultExpandedIdsRef = useRef<Set<string> | undefined>(
      computeExpandedIds(nodeMapRef.current, defaultSelectedFileId),
    );

    const init = useCallback(
      (value: FileNode[]) => {
        const newMap = buildNodeMap(value);
        nodeMapRef.current = newMap;
        baselineRef.current = cloneTree(value);
        workspaceGenerationRef.current += 1;
        loadPromisesRef.current = new Map();
        defaultExpandedIdsRef.current = computeExpandedIds(newMap, defaultSelectedFileId);
        setTree(value);
        setActiveFileId(null);
        setTabs([]);
        setLoadingIds(new Set());
        setFileTreeKey((k) => k + 1);
      },
      [defaultSelectedFileId, computeExpandedIds],
    );

    const prevValueRef = useRef(value);
    useEffect(() => {
      const prevValue = prevValueRef.current;
      const isSameValue = value === prevValue;
      const isRepeatedEmptyValue = prevValue?.length === 0 && value?.length === 0;

      if (value === undefined || isSameValue || isRepeatedEmptyValue) {
        return;
      }
      prevValueRef.current = value;
      init(value);
    }, [value, init]);

    const handleSelectFile = useCallback(
      async (id: string) => {
        const node = nodeMapRef.current.get(id);
        if (node?.type !== "file") {
          return;
        }

        setActiveFileId(id);
        setTabs((prev) => (prev.some((t) => t.id === id) ? prev : [...prev, { id, name: node.name }]));

        if (onLoadContent && isFileContentPending(node)) {
          let load = loadPromisesRef.current.get(id);
          if (!load) {
            const generation = workspaceGenerationRef.current;
            setLoadingIds((current) => new Set(current).add(id));
            load = onLoadContent(id)
              .then((content) => {
                if (generation !== workspaceGenerationRef.current) return;
                const current = nodeMapRef.current.get(id);
                if (!current || !isFileContentPending(current)) return;
                nodeMapRef.current.set(id, { ...current, content });
                setTree((prev) => patchNode(prev, id, { content }));
                baselineRef.current = patchNode(baselineRef.current, id, { content });
              })
              .catch(() => undefined)
              .finally(() => {
                if (loadPromisesRef.current.get(id) !== load) return;
                loadPromisesRef.current.delete(id);
                setLoadingIds((current) => {
                  const next = new Set(current);
                  next.delete(id);
                  return next;
                });
              });
            loadPromisesRef.current.set(id, load);
          }
          await load;
        }
      },
      [onLoadContent],
    );

    const handleSelectFileRef = useRef(handleSelectFile);
    handleSelectFileRef.current = handleSelectFile;

    // Initial open only — do not re-run when handleSelectFile identity changes.
    useEffect(() => {
      if (defaultSelectedFileId) {
        void handleSelectFileRef.current(defaultSelectedFileId);
      }
    }, [defaultSelectedFileId, fileTreeKey]);

    const handleTabClose = useCallback(
      (id: string) => {
        setTabs((prev) => {
          const next = prev.filter((t) => t.id !== id);
          if (activeFileId === id) {
            setActiveFileId(next.length ? next[next.length - 1].id : null);
          }
          return next;
        });
      },
      [activeFileId],
    );

    const handleContentChange = useCallback((id: string, content: string) => {
      const node = nodeMapRef.current.get(id);
      if (node) {
        nodeMapRef.current.set(id, { ...node, content });
      }
      setTree((prev) => patchNode(prev, id, { content }));
      onChange?.({ action: ChangeAction.UPDATE, id, content }, tree);
    }, []);

    const handleTreeChange = useCallback(
      (newTree: FileNode[], change: FileChange) => {
        const map = nodeMapRef.current;
        switch (change.action) {
          case ChangeAction.CREATE: {
            const newNode: FileNode = {
              id: change.id,
              name: change.name,
              type: change.type,
              parent_id: change.parent_id,
              ...(change.type === "directory" ? { children: [] } : {}),
            };
            map.set(change.id, newNode);
            if (change.parent_id) {
              const parent = map.get(change.parent_id);
              if (parent) {
                parent.children = [...(parent.children ?? []), newNode];
              }
            }
            break;
          }
          case ChangeAction.DELETE: {
            const node = map.get(change.id);
            if (node?.parent_id) {
              const parent = map.get(node.parent_id);
              if (parent?.children) {
                parent.children = parent.children.filter((c) => c.id !== change.id);
              }
            }
            const removeSubtree = (id: string) => {
              const n = map.get(id);
              map.delete(id);
              n?.children?.forEach((c) => {
                removeSubtree(c.id);
              });
            };
            removeSubtree(change.id);
            break;
          }
          case ChangeAction.RENAME: {
            const n = map.get(change.id);
            if (n) {
              n.name = change.name;
            }
            break;
          }
          case ChangeAction.MOVE: {
            const n = map.get(change.id);
            if (n) {
              if (n.parent_id) {
                const oldParent = map.get(n.parent_id);
                if (oldParent?.children) {
                  oldParent.children = oldParent.children.filter((c) => c.id !== change.id);
                }
              }
              if (change.parent_id) {
                const newParent = map.get(change.parent_id);
                if (newParent) {
                  newParent.children = [...(newParent.children ?? []), n];
                }
              }
              n.parent_id = change.parent_id;
            }
            break;
          }
        }
        setTree(newTree);
        onChange?.(change, newTree);
        setTabs((prev) => {
          let next = prev.filter((t) => map.has(t.id));
          if (change.action === ChangeAction.RENAME) {
            next = next.map((t) => (t.id === change.id ? { ...t, name: change.name } : t));
          }
          if (activeFileId && !map.has(activeFileId)) {
            setActiveFileId(next.length ? next[next.length - 1].id : null);
          }
          return next;
        });
      },
      [activeFileId],
    );

    useImperativeHandle(ref, () => ({
      getTree: () => cloneTree(treeRef.current),
      getChanges: () => diffTree(baselineRef.current, treeRef.current),
      commitChange: (change) => {
        baselineRef.current = applyFileChange(baselineRef.current, change);
      },
    }));

    return (
      <div
        className={cn(
          "flex h-full min-h-0 w-full overflow-hidden border bg-background text-sm text-foreground",
          className,
        )}
        style={{ height, ...style }}
      >
        <ResizablePanelGroup orientation="horizontal">
          <ResizablePanel
            id="file-tree"
            defaultSize="15rem"
            minSize="10rem"
            maxSize="30rem"
            className="flex min-w-0 flex-col overflow-hidden bg-background"
            groupResizeBehavior="preserve-pixel-size"
          >
            <FileTree
              key={fileTreeKey}
              tree={tree}
              nodeMap={nodeMapRef.current}
              defaultExpandedIds={defaultExpandedIdsRef.current}
              activeFileId={activeFileId}
              onSelectFile={handleSelectFile}
              onTreeChange={handleTreeChange}
              readOnly={readOnly}
            />
          </ResizablePanel>
          <ResizableHandle aria-label="调整侧栏宽度" />
          <ResizablePanel id="file-editor" minSize="20rem" className="flex min-h-0 min-w-0 flex-col">
            <EditorPanel
              tabs={tabs}
              activeFileId={activeFileId}
              file={activeFile}
              loading={activeFileId !== null && loadingIds.has(activeFileId)}
              onTabSelect={setActiveFileId}
              onTabClose={handleTabClose}
              onContentChange={handleContentChange}
              readOnly={
                readOnly ||
                activeFile?.contentReadOnly === true ||
                (activeFileId !== null && loadingIds.has(activeFileId))
              }
              codeEditorProps={codeEditorProps}
            />
          </ResizablePanel>
        </ResizablePanelGroup>
      </div>
    );
  },
);

FileWorkspace.displayName = "FileWorkspace";

export default FileWorkspace;
