import { ChangeAction, type FileChange, type FileNode } from "./interface";

export { getLanguageExtension } from "../CodeEditor/utils";

/** Tree listing omitted file body — fetch via `onLoadContent`. */
export function isFileContentPending(node: FileNode): boolean {
  return node.type === "file" && node.content === null;
}

function hasLoadedFileContent(content: string | null | undefined): content is string {
  return typeof content === "string";
}

/** 递归遍历树，构建 id → FileNode 索引，同时填充每个节点的 parent_id */
export function buildNodeMap(tree: FileNode[]): Map<string, FileNode> {
  const map = new Map<string, FileNode>();
  const walk = (nodes: FileNode[], pid: string | null) => {
    for (const n of nodes) {
      n.parent_id = pid;
      map.set(n.id, n);
      if (n.children) {
        walk(n.children, n.id);
      }
    }
  };
  walk(tree, null);
  return map;
}

/** 深拷贝文件树，切断与原树的对象引用 */
export function cloneTree(nodes: FileNode[]): FileNode[] {
  return nodes.map((n) => ({
    ...n,
    children: n.children ? cloneTree(n.children) : undefined,
  }));
}

/**
 * 不可变树操作：在树中查找 id 节点，执行 op 回调返回新的同级数组。
 * 返回整棵新树，未找到返回 null。
 */
export function updateTree(
  tree: FileNode[],
  id: string,
  op: (node: FileNode, siblings: FileNode[], idx: number) => FileNode[],
): FileNode[] | null {
  for (let i = 0; i < tree.length; i++) {
    if (tree[i].id === id) {
      return op(tree[i], tree, i);
    }
    if (tree[i].children) {
      const result = updateTree(tree[i].children!, id, op);
      if (result) {
        const copy = [...tree];
        copy[i] = { ...copy[i], children: result };
        return copy;
      }
    }
  }
  return null;
}

/** 判断 targetId 是否是 node 的后代 */
export function isDescendant(node: FileNode, targetId: string): boolean {
  if (!node.children) {
    return false;
  }
  for (const child of node.children) {
    if (child.id === targetId || isDescendant(child, targetId)) {
      return true;
    }
  }
  return false;
}

/** 不可变地更新树中某个节点的字段 */
export function patchNode(tree: FileNode[], id: string, patch: Partial<FileNode>): FileNode[] {
  return tree.map((n) => {
    if (n.id === id) {
      return { ...n, ...patch };
    }
    if (n.children) {
      return { ...n, children: patchNode(n.children, id, patch) };
    }
    return n;
  });
}

function removeNode(tree: FileNode[], id: string): { tree: FileNode[]; node: FileNode | null } {
  for (let index = 0; index < tree.length; index++) {
    const candidate = tree[index]!;
    if (candidate.id === id) {
      return { tree: [...tree.slice(0, index), ...tree.slice(index + 1)], node: candidate };
    }
    if (candidate.children) {
      const removed = removeNode(candidate.children, id);
      if (removed.node) {
        const next = [...tree];
        next[index] = { ...candidate, children: removed.tree };
        return { tree: next, node: removed.node };
      }
    }
  }
  return { tree, node: null };
}

function insertNode(tree: FileNode[], parentId: string | null, node: FileNode): FileNode[] {
  if (parentId === null) return [...tree, { ...node, parent_id: null }];
  return tree.map((candidate) => {
    if (candidate.id === parentId) {
      return { ...candidate, children: [...(candidate.children ?? []), { ...node, parent_id: parentId }] };
    }
    return candidate.children ? { ...candidate, children: insertNode(candidate.children, parentId, node) } : candidate;
  });
}

/** Advance a persisted baseline by exactly one server-confirmed change. */
export function applyFileChange(tree: FileNode[], change: FileChange): FileNode[] {
  switch (change.action) {
    case ChangeAction.CREATE:
      return insertNode(tree, change.parent_id, {
        id: change.id,
        name: change.name,
        type: change.type,
        parent_id: change.parent_id,
        ...(change.type === "directory" ? { children: [] } : {}),
        ...(change.content === undefined ? {} : { content: change.content }),
      });
    case ChangeAction.DELETE:
      return removeNode(tree, change.id).tree;
    case ChangeAction.RENAME:
      return patchNode(tree, change.id, { name: change.name });
    case ChangeAction.UPDATE:
      return patchNode(tree, change.id, { content: change.content });
    case ChangeAction.MOVE: {
      const removed = removeNode(tree, change.id);
      return removed.node ? insertNode(removed.tree, change.parent_id, removed.node) : tree;
    }
  }
}

/**
 * 对比基线树与当前树，生成最小 FileChange 变更集。
 * DELETE 只报告被删除子树的根节点；CREATE 按父→子排序确保可顺序重放。
 */
export function diffTree(oldTree: FileNode[], newTree: FileNode[]): FileChange[] {
  const changes: FileChange[] = [];
  const oldMap = buildNodeMap(oldTree);
  const newMap = buildNodeMap(newTree);

  const deletedIds = new Set<string>();
  for (const [id] of oldMap) {
    if (!newMap.has(id)) {
      deletedIds.add(id);
    }
  }
  for (const id of deletedIds) {
    let pid = oldMap.get(id)!.parent_id;
    let covered = false;
    while (pid) {
      if (deletedIds.has(pid)) {
        covered = true;
        break;
      }
      pid = oldMap.get(pid)?.parent_id ?? null;
    }
    if (!covered) {
      changes.push({ action: ChangeAction.DELETE, id });
    }
  }

  const created: FileNode[] = [];
  for (const [id, node] of newMap) {
    if (!oldMap.has(id)) {
      created.push(node);
    }
  }
  const depth = (n: FileNode): number => {
    let d = 0;
    let pid = n.parent_id;
    while (pid) {
      d++;
      pid = newMap.get(pid)?.parent_id ?? null;
    }
    return d;
  };
  created.sort((a, b) => depth(a) - depth(b));
  for (const n of created) {
    changes.push({
      action: ChangeAction.CREATE,
      id: n.id,
      parent_id: n.parent_id ?? null,
      name: n.name,
      type: n.type,
      ...(n.type === "file" && hasLoadedFileContent(n.content) ? { content: n.content } : {}),
    });
  }

  for (const [id, newNode] of newMap) {
    const oldNode = oldMap.get(id);
    if (!oldNode) {
      continue;
    }

    if (oldNode.name !== newNode.name) {
      changes.push({ action: ChangeAction.RENAME, id, name: newNode.name });
    }
    if (oldNode.parent_id !== newNode.parent_id) {
      changes.push({
        action: ChangeAction.MOVE,
        id,
        parent_id: newNode.parent_id ?? null,
      });
    }
    if (
      newNode.type === "file" &&
      hasLoadedFileContent(oldNode.content) &&
      hasLoadedFileContent(newNode.content) &&
      oldNode.content !== newNode.content
    ) {
      changes.push({
        action: ChangeAction.UPDATE,
        id,
        content: newNode.content,
      });
    }
  }

  return changes;
}
