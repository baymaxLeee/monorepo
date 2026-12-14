import {
  type Component,
  Container,
  CURSOR_MARKER,
  decodePrintableKey,
  type Focusable,
  getKeybindings,
  type Keybinding,
  Spacer,
  sliceByColumn,
  Text,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "#tui";

import type { SessionTreeNode } from "../../../core/session-manager.ts";
import { theme } from "../theme/theme.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import { formatKeyText } from "./keybinding-hints.ts";

/** Gutter info: position (displayIndent where connector was) and whether to show │ */
interface GutterInfo {
  position: number; // displayIndent level where the connector was shown
  show: boolean; // true = show │, false = show spaces
}

/** Flattened tree node for navigation */
interface FlatNode {
  node: SessionTreeNode;
  /** Indentation level (each level = 3 chars) */
  indent: number;
  /** Whether to show connector (├─ or └─) - true if parent has multiple children */
  showConnector: boolean;
  /** If showConnector, true = last sibling (└─), false = not last (├─) */
  isLast: boolean;
  /** Gutter info for each ancestor branch point */
  gutters: GutterInfo[];
  /** True if this node is a root under a virtual branching root (multiple roots) */
  isVirtualRootChild: boolean;
}

interface HorizontalViewportRow {
  gutter: string;
  body: string;
  anchorCol: number;
  bodyWidth: number;
  isSelected: boolean;
}

const TREE_GUTTER_WIDTH = 2;
const MIN_VISIBLE_ANCHOR_CONTENT_WIDTH = 4;
const MAX_VISIBLE_ANCHOR_CONTENT_WIDTH = 20;
const MIN_ANCHOR_CONTEXT_WIDTH = 2;
const MAX_ANCHOR_CONTEXT_WIDTH = 12;

/**
 * Render tree rows into a horizontally clipped viewport.
 *
 * The tree gutter is always kept visible. The row bodies are shifted left only
 * when the selected row's anchor (the start of its entry text after tree
 * indentation/markers) would otherwise be too far right to see useful content.
 */
function renderHorizontalViewport(rows: HorizontalViewportRow[], width: number): string[] {
  const viewportWidth = Math.max(0, width - TREE_GUTTER_WIDTH);
  const maxBodyWidth = rows.reduce((max, row) => Math.max(max, row.bodyWidth), 0);
  const maxHorizontalScroll = Math.max(0, maxBodyWidth - viewportWidth);
  const selectedRow = rows.find((row) => row.isSelected);

  // Only pan horizontally when needed to keep enough selected-row content visible after its anchor.
  let horizontalScroll = 0;
  if (selectedRow && maxHorizontalScroll > 0) {
    const minVisibleAnchorContentWidth = Math.min(
      MAX_VISIBLE_ANCHOR_CONTENT_WIDTH,
      Math.max(MIN_VISIBLE_ANCHOR_CONTENT_WIDTH, Math.floor(viewportWidth / 3)),
    );
    if (selectedRow.anchorCol > viewportWidth - minVisibleAnchorContentWidth) {
      const anchorContextWidth = Math.min(
        MAX_ANCHOR_CONTEXT_WIDTH,
        Math.max(MIN_ANCHOR_CONTEXT_WIDTH, Math.floor(viewportWidth / 4)),
      );
      horizontalScroll = Math.min(maxHorizontalScroll, selectedRow.anchorCol - anchorContextWidth);
    }
  }

  // Clip only the body; the fixed-width gutter remains visible as navigation context.
  return rows.map((row) => {
    const line =
      horizontalScroll > 0
        ? `${row.gutter}${sliceByColumn(row.body, horizontalScroll, viewportWidth, true)}\x1b[0m`
        : row.gutter + row.body;
    return truncateToWidth(line, width, "");
  });
}

/** Filter mode for tree display */
export type FilterMode = "default" | "user-only" | "all";

/**
 * Tree list component with selection and ASCII art visualization
 */
class TreeList implements Component {
  private flatNodes: FlatNode[] = [];
  private filteredNodes: FlatNode[] = [];
  private selectedIndex = 0;
  private currentLeafId: string | null;
  private maxVisibleLines: number;
  private filterMode: FilterMode = "default";
  private searchQuery = "";
  private multipleRoots = false;
  private activePathIds: Set<string> = new Set();
  private visibleParentMap: Map<string, string | null> = new Map();
  private visibleChildrenMap: Map<string | null, string[]> = new Map();
  private lastSelectedId: string | null = null;
  private foldedNodes: Set<string> = new Set();

  public onSelect?: (entryId: string) => void;
  public onCancel?: () => void;
  public onCopy?: (text: string | undefined) => void;

  constructor(
    tree: SessionTreeNode[],
    currentLeafId: string | null,
    maxVisibleLines: number,
    initialSelectedId?: string,
    initialFilterMode?: FilterMode,
  ) {
    this.currentLeafId = currentLeafId;
    this.maxVisibleLines = maxVisibleLines;
    this.filterMode = initialFilterMode ?? "default";
    this.multipleRoots = tree.length > 1;
    this.flatNodes = this.flattenTree(tree);
    this.buildActivePath();
    this.applyFilter();

    // Start with initialSelectedId if provided, otherwise current leaf
    const targetId = initialSelectedId ?? currentLeafId;
    this.selectedIndex = this.findNearestVisibleIndex(targetId);
    this.lastSelectedId = this.filteredNodes[this.selectedIndex]?.node.entry.id ?? null;
  }

  /**
   * Find the index of the nearest visible entry, walking up the parent chain if needed.
   * Returns the index in filteredNodes, or the last index as fallback.
   */
  private findNearestVisibleIndex(entryId: string | null): number {
    if (this.filteredNodes.length === 0) return 0;

    // Build a map for parent lookup
    const entryMap = new Map<string, FlatNode>();
    for (const flatNode of this.flatNodes) {
      entryMap.set(flatNode.node.entry.id, flatNode);
    }

    // Build a map of visible entry IDs to their indices in filteredNodes
    const visibleIdToIndex = new Map<string, number>(this.filteredNodes.map((node, i) => [node.node.entry.id, i]));

    // Walk from entryId up to root, looking for a visible entry
    let currentId = entryId;
    while (currentId !== null) {
      const index = visibleIdToIndex.get(currentId);
      if (index !== undefined) return index;
      const node = entryMap.get(currentId);
      if (!node) break;
      currentId = node.node.entry.parentId ?? null;
    }

    // Fallback: last visible entry
    return this.filteredNodes.length - 1;
  }

  /** Build the set of entry IDs on the path from root to current leaf */
  private buildActivePath(): void {
    this.activePathIds.clear();
    if (!this.currentLeafId) return;

    // Build a map of id -> entry for parent lookup
    const entryMap = new Map<string, FlatNode>();
    for (const flatNode of this.flatNodes) {
      entryMap.set(flatNode.node.entry.id, flatNode);
    }

    // Walk from leaf to root
    let currentId: string | null = this.currentLeafId;
    while (currentId) {
      this.activePathIds.add(currentId);
      const node = entryMap.get(currentId);
      if (!node) break;
      currentId = node.node.entry.parentId ?? null;
    }
  }

  private flattenTree(roots: SessionTreeNode[]): FlatNode[] {
    const result: FlatNode[] = [];

    // Indentation rules:
    // - At indent 0: stay at 0 unless parent has >1 children (then +1)
    // - At indent 1: children always go to indent 2 (visual grouping of subtree)
    // - At indent 2+: stay flat for single-child chains, +1 only if parent branches

    // Stack items: [node, indent, justBranched, showConnector, isLast, gutters, isVirtualRootChild]
    type StackItem = [SessionTreeNode, number, boolean, boolean, boolean, GutterInfo[], boolean];
    const stack: StackItem[] = [];

    // Determine which subtrees contain the active leaf (to sort current branch first)
    // Use iterative post-order traversal to avoid stack overflow
    const containsActive = new Map<SessionTreeNode, boolean>();
    const leafId = this.currentLeafId;
    {
      // Build list in pre-order, then process in reverse for post-order effect
      const allNodes: SessionTreeNode[] = [];
      const preOrderStack: SessionTreeNode[] = [...roots];
      while (preOrderStack.length > 0) {
        const node = preOrderStack.pop()!;
        allNodes.push(node);
        // Push children in reverse so they're processed left-to-right
        for (let i = node.children.length - 1; i >= 0; i--) {
          preOrderStack.push(node.children[i]);
        }
      }
      // Process in reverse (post-order): children before parents
      for (let i = allNodes.length - 1; i >= 0; i--) {
        const node = allNodes[i];
        let has = leafId !== null && node.entry.id === leafId;
        for (const child of node.children) {
          if (containsActive.get(child)) {
            has = true;
          }
        }
        containsActive.set(node, has);
      }
    }

    // Add roots in reverse order, prioritizing the one containing the active leaf
    // If multiple roots, treat them as children of a virtual root that branches
    const multipleRoots = roots.length > 1;
    const orderedRoots = [...roots].sort((a, b) => Number(containsActive.get(b)) - Number(containsActive.get(a)));
    for (let i = orderedRoots.length - 1; i >= 0; i--) {
      const isLast = i === orderedRoots.length - 1;
      stack.push([orderedRoots[i], multipleRoots ? 1 : 0, multipleRoots, multipleRoots, isLast, [], multipleRoots]);
    }

    while (stack.length > 0) {
      const [node, indent, justBranched, showConnector, isLast, gutters, isVirtualRootChild] = stack.pop()!;

      result.push({ node, indent, showConnector, isLast, gutters, isVirtualRootChild });

      const children = node.children;
      const multipleChildren = children.length > 1;

      // Order children so the branch containing the active leaf comes first
      const orderedChildren = (() => {
        const prioritized: SessionTreeNode[] = [];
        const rest: SessionTreeNode[] = [];
        for (const child of children) {
          if (containsActive.get(child)) {
            prioritized.push(child);
          } else {
            rest.push(child);
          }
        }
        return [...prioritized, ...rest];
      })();

      // Calculate child indent
      let childIndent: number;
      if (multipleChildren) {
        // Parent branches: children get +1
        childIndent = indent + 1;
      } else if (justBranched && indent > 0) {
        // First generation after a branch: +1 for visual grouping
        childIndent = indent + 1;
      } else {
        // Single-child chain: stay flat
        childIndent = indent;
      }

      // Build gutters for children
      // If this node showed a connector, add a gutter entry for descendants
      // Only add gutter if connector is actually displayed (not suppressed for virtual root children)
      const connectorDisplayed = showConnector && !isVirtualRootChild;
      // When connector is displayed, add a gutter entry at the connector's position
      // Connector is at position (displayIndent - 1), so gutter should be there too
      const currentDisplayIndent = this.multipleRoots ? Math.max(0, indent - 1) : indent;
      const connectorPosition = Math.max(0, currentDisplayIndent - 1);
      const childGutters: GutterInfo[] = connectorDisplayed
        ? [...gutters, { position: connectorPosition, show: !isLast }]
        : gutters;

      // Add children in reverse order
      for (let i = orderedChildren.length - 1; i >= 0; i--) {
        const childIsLast = i === orderedChildren.length - 1;
        stack.push([
          orderedChildren[i],
          childIndent,
          multipleChildren,
          multipleChildren,
          childIsLast,
          childGutters,
          false,
        ]);
      }
    }

    return result;
  }

  private applyFilter(): void {
    // Update lastSelectedId only when we have a valid selection (non-empty list)
    // This preserves the selection when switching through empty filter results
    if (this.filteredNodes.length > 0) {
      this.lastSelectedId = this.filteredNodes[this.selectedIndex]?.node.entry.id ?? this.lastSelectedId;
    }

    const searchTokens = this.searchQuery.toLowerCase().split(/\s+/).filter(Boolean);

    this.filteredNodes = this.flatNodes.filter((flatNode) => {
      const entry = flatNode.node.entry;

      if (this.filterMode === "user-only" && entry.role !== "user") return false;
      if (this.filterMode === "default" && entry.role === "assistant" && !entry.text && entry.id !== this.currentLeafId)
        return false;
      // Apply search filter
      if (searchTokens.length > 0) {
        const nodeText = this.getSearchableText(flatNode.node).toLowerCase();
        return searchTokens.every((token) => nodeText.includes(token));
      }

      return true;
    });

    // Filter out descendants of folded nodes.
    if (this.foldedNodes.size > 0) {
      const skipSet = new Set<string>();
      for (const flatNode of this.flatNodes) {
        const { id, parentId } = flatNode.node.entry;
        if (parentId != null && (this.foldedNodes.has(parentId) || skipSet.has(parentId))) {
          skipSet.add(id);
        }
      }
      this.filteredNodes = this.filteredNodes.filter((flatNode) => !skipSet.has(flatNode.node.entry.id));
    }

    // Recalculate visual structure (indent, connectors, gutters) based on visible tree
    this.recalculateVisualStructure();

    // Try to preserve cursor on the same node, or find nearest visible ancestor
    if (this.lastSelectedId) {
      this.selectedIndex = this.findNearestVisibleIndex(this.lastSelectedId);
    } else if (this.selectedIndex >= this.filteredNodes.length) {
      // Clamp index if out of bounds
      this.selectedIndex = Math.max(0, this.filteredNodes.length - 1);
    }

    // Update lastSelectedId to the actual selection (may have changed due to parent walk)
    if (this.filteredNodes.length > 0) {
      this.lastSelectedId = this.filteredNodes[this.selectedIndex]?.node.entry.id ?? this.lastSelectedId;
    }
  }

  /**
   * Recompute indentation/connectors for the filtered view
   *
   * Filtering can hide intermediate entries; descendants attach to the nearest visible ancestor.
   * Keep indentation semantics aligned with flattenTree() so single-child chains don't drift right.
   */
  private recalculateVisualStructure(): void {
    if (this.filteredNodes.length === 0) return;

    const visibleIds = new Set(this.filteredNodes.map((n) => n.node.entry.id));

    // Build entry map for efficient parent lookup (using full tree)
    const entryMap = new Map<string, FlatNode>();
    for (const flatNode of this.flatNodes) {
      entryMap.set(flatNode.node.entry.id, flatNode);
    }

    // Find nearest visible ancestor for a node
    const findVisibleAncestor = (nodeId: string): string | null => {
      let currentId = entryMap.get(nodeId)?.node.entry.parentId ?? null;
      while (currentId !== null) {
        if (visibleIds.has(currentId)) {
          return currentId;
        }
        currentId = entryMap.get(currentId)?.node.entry.parentId ?? null;
      }
      return null;
    };

    // Build visible tree structure:
    // - visibleParent: nodeId → nearest visible ancestor (or null for roots)
    // - visibleChildren: parentId → list of visible children (in filteredNodes order)
    const visibleParent = new Map<string, string | null>();
    const visibleChildren = new Map<string | null, string[]>();
    visibleChildren.set(null, []); // root-level nodes

    for (const flatNode of this.filteredNodes) {
      const nodeId = flatNode.node.entry.id;
      const ancestorId = findVisibleAncestor(nodeId);
      visibleParent.set(nodeId, ancestorId);

      if (!visibleChildren.has(ancestorId)) {
        visibleChildren.set(ancestorId, []);
      }
      visibleChildren.get(ancestorId)!.push(nodeId);
    }

    // Update multipleRoots based on visible roots
    const visibleRootIds = visibleChildren.get(null)!;
    this.multipleRoots = visibleRootIds.length > 1;

    // Build a map for quick lookup: nodeId → FlatNode
    const filteredNodeMap = new Map<string, FlatNode>();
    for (const flatNode of this.filteredNodes) {
      filteredNodeMap.set(flatNode.node.entry.id, flatNode);
    }

    // DFS over the visible tree using flattenTree() indentation semantics
    // Stack items: [nodeId, indent, justBranched, showConnector, isLast, gutters, isVirtualRootChild]
    type StackItem = [string, number, boolean, boolean, boolean, GutterInfo[], boolean];
    const stack: StackItem[] = [];

    // Add visible roots in reverse order (to process in forward order via stack)
    for (let i = visibleRootIds.length - 1; i >= 0; i--) {
      const isLast = i === visibleRootIds.length - 1;
      stack.push([
        visibleRootIds[i],
        this.multipleRoots ? 1 : 0,
        this.multipleRoots,
        this.multipleRoots,
        isLast,
        [],
        this.multipleRoots,
      ]);
    }

    while (stack.length > 0) {
      const [nodeId, indent, justBranched, showConnector, isLast, gutters, isVirtualRootChild] = stack.pop()!;

      const flatNode = filteredNodeMap.get(nodeId);
      if (!flatNode) continue;

      // Update this node's visual properties
      flatNode.indent = indent;
      flatNode.showConnector = showConnector;
      flatNode.isLast = isLast;
      flatNode.gutters = gutters;
      flatNode.isVirtualRootChild = isVirtualRootChild;

      // Get visible children of this node
      const children = visibleChildren.get(nodeId) || [];
      const multipleChildren = children.length > 1;

      // Child indent follows flattenTree(): branch points (and first generation after a branch) shift +1
      let childIndent: number;
      if (multipleChildren) {
        childIndent = indent + 1;
      } else if (justBranched && indent > 0) {
        childIndent = indent + 1;
      } else {
        childIndent = indent;
      }

      // Child gutters follow flattenTree() connector/gutter rules
      const connectorDisplayed = showConnector && !isVirtualRootChild;
      const currentDisplayIndent = this.multipleRoots ? Math.max(0, indent - 1) : indent;
      const connectorPosition = Math.max(0, currentDisplayIndent - 1);
      const childGutters: GutterInfo[] = connectorDisplayed
        ? [...gutters, { position: connectorPosition, show: !isLast }]
        : gutters;

      // Add children in reverse order (to process in forward order via stack)
      for (let i = children.length - 1; i >= 0; i--) {
        const childIsLast = i === children.length - 1;
        stack.push([children[i], childIndent, multipleChildren, multipleChildren, childIsLast, childGutters, false]);
      }
    }

    // Store visible tree maps for ancestor/descendant lookups in navigation
    this.visibleParentMap = visibleParent;
    this.visibleChildrenMap = visibleChildren;
  }

  /** Get searchable text content from a node */

  private getSearchableText({ entry }: SessionTreeNode): string {
    return `${entry.role} ${entry.id} ${entry.text}`;
  }

  invalidate(): void {}

  getSearchQuery(): string {
    return this.searchQuery;
  }

  getSelectedNode(): SessionTreeNode | undefined {
    return this.filteredNodes[this.selectedIndex]?.node;
  }

  copySelected(): void {
    const node = this.getSelectedNode();
    this.onCopy?.(node ? node.entry.text : undefined);
  }

  private getStatusLabels(): string {
    let labels = "";
    switch (this.filterMode) {
      case "user-only":
        labels += " [user]";
        break;
      case "all":
        labels += " [all]";
        break;
    }
    return labels;
  }

  render(width: number): string[] {
    const lines: string[] = [];

    if (this.filteredNodes.length === 0) {
      lines.push(truncateToWidth(theme.fg("muted", "  No entries found"), width));
      lines.push(truncateToWidth(theme.fg("muted", `  (0/0)${this.getStatusLabels()}`), width));
      return lines;
    }

    const startIndex = Math.max(
      0,
      Math.min(
        this.selectedIndex - Math.floor(this.maxVisibleLines / 2),
        this.filteredNodes.length - this.maxVisibleLines,
      ),
    );
    const endIndex = Math.min(startIndex + this.maxVisibleLines, this.filteredNodes.length);

    const renderedRows: HorizontalViewportRow[] = [];
    for (let i = startIndex; i < endIndex; i++) {
      const flatNode = this.filteredNodes[i];
      const entry = flatNode.node.entry;
      const isSelected = i === this.selectedIndex;

      // Build line: cursor + prefix + path marker + content
      const cursor = isSelected ? theme.fg("accent", "› ") : "  ";

      // If multiple roots, shift display (roots at 0, not 1)
      const displayIndent = this.multipleRoots ? Math.max(0, flatNode.indent - 1) : flatNode.indent;

      // Build prefix with gutters at their correct positions
      // Each gutter has a position (displayIndent where its connector was shown)
      const connector = flatNode.showConnector && !flatNode.isVirtualRootChild ? (flatNode.isLast ? "└─ " : "├─ ") : "";
      const connectorPosition = connector ? displayIndent - 1 : -1;

      // Build prefix char by char, placing gutters and connector at their positions
      const totalChars = displayIndent * 3;
      const prefixChars: string[] = [];
      const isFolded = this.foldedNodes.has(entry.id);
      for (let i = 0; i < totalChars; i++) {
        const level = Math.floor(i / 3);
        const posInLevel = i % 3;

        // Check if there's a gutter at this level
        const gutter = flatNode.gutters.find((g) => g.position === level);
        if (gutter) {
          if (posInLevel === 0) {
            prefixChars.push(gutter.show ? "│" : " ");
          } else {
            prefixChars.push(" ");
          }
        } else if (connector && level === connectorPosition) {
          // Connector at this level, with fold indicator
          if (posInLevel === 0) {
            prefixChars.push(flatNode.isLast ? "└" : "├");
          } else if (posInLevel === 1) {
            const foldable = this.isFoldable(entry.id);
            prefixChars.push(isFolded ? "⊞" : foldable ? "⊟" : "─");
          } else {
            prefixChars.push(" ");
          }
        } else {
          prefixChars.push(" ");
        }
      }
      const prefix = prefixChars.join("");

      // Fold marker for nodes without connectors (roots)
      const showsFoldInConnector = flatNode.showConnector && !flatNode.isVirtualRootChild;
      const foldMarker = isFolded && !showsFoldInConnector ? theme.fg("accent", "⊞ ") : "";

      // Active path marker - shown right before the entry text
      const isOnActivePath = this.activePathIds.has(entry.id);
      const pathMarker = isOnActivePath ? theme.fg("accent", "• ") : "";

      const content = this.getEntryDisplayText(flatNode.node, isSelected);
      const prefixPart = theme.fg("dim", prefix) + foldMarker + pathMarker;
      const anchorCol = visibleWidth(prefixPart);
      let gutter = cursor;
      let body = prefixPart + content;
      if (isSelected) {
        gutter = theme.bg("selectedBg", gutter);
        body = theme.bg("selectedBg", body);
      }
      renderedRows.push({ gutter, body, anchorCol, bodyWidth: visibleWidth(body), isSelected });
    }

    lines.push(...renderHorizontalViewport(renderedRows, width));
    lines.push(
      truncateToWidth(
        theme.fg("muted", `  (${this.selectedIndex + 1}/${this.filteredNodes.length})${this.getStatusLabels()}`),
        width,
      ),
    );

    return lines;
  }

  private getEntryDisplayText(node: SessionTreeNode, isSelected: boolean): string {
    const { role, text } = node.entry;
    const content = text.replace(/[\r\n\t]/g, " ").trim();
    const result =
      theme.fg(role === "user" ? "accent" : "success", role + ": ") + (content || theme.fg("muted", "(no content)"));
    return isSelected ? theme.bold(result) : result;
  }
  handleInput(keyData: string): void {
    const kb = getKeybindings();
    if (kb.matches(keyData, "tui.select.up")) {
      this.selectedIndex = this.selectedIndex === 0 ? this.filteredNodes.length - 1 : this.selectedIndex - 1;
    } else if (kb.matches(keyData, "tui.select.down")) {
      this.selectedIndex = this.selectedIndex === this.filteredNodes.length - 1 ? 0 : this.selectedIndex + 1;
    } else if (kb.matches(keyData, "app.tree.foldOrUp")) {
      const currentId = this.filteredNodes[this.selectedIndex]?.node.entry.id;
      if (currentId && this.isFoldable(currentId) && !this.foldedNodes.has(currentId)) {
        this.foldedNodes.add(currentId);
        this.applyFilter();
      } else {
        this.selectedIndex = this.findBranchSegmentStart("up");
      }
    } else if (kb.matches(keyData, "app.tree.unfoldOrDown")) {
      const currentId = this.filteredNodes[this.selectedIndex]?.node.entry.id;
      if (currentId && this.foldedNodes.has(currentId)) {
        this.foldedNodes.delete(currentId);
        this.applyFilter();
      } else {
        this.selectedIndex = this.findBranchSegmentStart("down");
      }
    } else if (kb.matches(keyData, "tui.editor.cursorLeft") || kb.matches(keyData, "tui.select.pageUp")) {
      // Page up
      this.selectedIndex = Math.max(0, this.selectedIndex - this.maxVisibleLines);
    } else if (kb.matches(keyData, "tui.editor.cursorRight") || kb.matches(keyData, "tui.select.pageDown")) {
      // Page down
      this.selectedIndex = Math.min(this.filteredNodes.length - 1, this.selectedIndex + this.maxVisibleLines);
    } else if (kb.matches(keyData, "tui.select.confirm")) {
      const selected = this.filteredNodes[this.selectedIndex];
      if (selected && this.onSelect) {
        this.onSelect(selected.node.entry.id);
      }
    } else if (kb.matches(keyData, "app.message.copy")) {
      this.copySelected();
    } else if (kb.matches(keyData, "tui.select.cancel")) {
      if (this.searchQuery) {
        this.searchQuery = "";
        this.foldedNodes.clear();
        this.applyFilter();
      } else {
        this.onCancel?.();
      }
    } else if (kb.matches(keyData, "app.tree.filter.default")) {
      // Direct filter: default
      this.filterMode = "default";
      this.foldedNodes.clear();
      this.applyFilter();
    } else if (kb.matches(keyData, "app.tree.filter.userOnly")) {
      // Toggle filter: user-only ↔ default
      this.filterMode = this.filterMode === "user-only" ? "default" : "user-only";
      this.foldedNodes.clear();
      this.applyFilter();
    } else if (kb.matches(keyData, "app.tree.filter.all")) {
      // Toggle filter: all ↔ default
      this.filterMode = this.filterMode === "all" ? "default" : "all";
      this.foldedNodes.clear();
      this.applyFilter();
    } else if (kb.matches(keyData, "app.tree.filter.cycleBackward")) {
      // Cycle filter backwards
      const modes: FilterMode[] = ["default", "user-only", "all"];
      const currentIndex = modes.indexOf(this.filterMode);
      this.filterMode = modes[(currentIndex - 1 + modes.length) % modes.length];
      this.foldedNodes.clear();
      this.applyFilter();
    } else if (kb.matches(keyData, "app.tree.filter.cycleForward")) {
      // Cycle filter forwards: default → user-only → all → default
      const modes: FilterMode[] = ["default", "user-only", "all"];
      const currentIndex = modes.indexOf(this.filterMode);
      this.filterMode = modes[(currentIndex + 1) % modes.length];
      this.foldedNodes.clear();
      this.applyFilter();
    } else if (kb.matches(keyData, "tui.editor.deleteCharBackward")) {
      if (this.searchQuery.length > 0) {
        this.searchQuery = this.searchQuery.slice(0, -1);
        this.foldedNodes.clear();
        this.applyFilter();
      }
    } else {
      const printable = decodePrintableKey(keyData);
      if (printable !== undefined) {
        this.searchQuery += printable;
        this.foldedNodes.clear();
        this.applyFilter();
        return;
      }
      const hasControlChars = [...keyData].some((ch) => {
        const code = ch.charCodeAt(0);
        return code < 32 || code === 0x7f || (code >= 0x80 && code <= 0x9f);
      });
      if (!hasControlChars && keyData.length > 0) {
        this.searchQuery += keyData;
        this.foldedNodes.clear();
        this.applyFilter();
      }
    }
  }

  /**
   * Whether a node can be folded. A node is foldable if it has visible children
   * and is either a root (no visible parent) or a segment start (visible parent
   * has multiple visible children).
   */
  private isFoldable(entryId: string): boolean {
    const children = this.visibleChildrenMap.get(entryId);
    if (!children || children.length === 0) return false;
    const parentId = this.visibleParentMap.get(entryId);
    if (parentId === null || parentId === undefined) return true;
    const siblings = this.visibleChildrenMap.get(parentId);
    return siblings !== undefined && siblings.length > 1;
  }

  /**
   * Find the index of the next branch segment start in the given direction.
   * A segment start is the first child of a branch point.
   *
   * "up" walks the visible parent chain; "down" walks visible children
   * (always following the first child).
   */
  private findBranchSegmentStart(direction: "up" | "down"): number {
    const selectedId = this.filteredNodes[this.selectedIndex]?.node.entry.id;
    if (!selectedId) return this.selectedIndex;

    const indexByEntryId = new Map(this.filteredNodes.map((node, i) => [node.node.entry.id, i]));
    let currentId: string = selectedId;
    if (direction === "down") {
      while (true) {
        const children: string[] = this.visibleChildrenMap.get(currentId) ?? [];
        if (children.length === 0) return indexByEntryId.get(currentId)!;
        if (children.length > 1) return indexByEntryId.get(children[0])!;
        currentId = children[0];
      }
    }

    // direction === "up"
    while (true) {
      const parentId: string | null = this.visibleParentMap.get(currentId) ?? null;
      if (parentId === null) return indexByEntryId.get(currentId)!;
      const children = this.visibleChildrenMap.get(parentId) ?? [];
      if (children.length > 1) {
        const segmentStart = indexByEntryId.get(currentId)!;
        if (segmentStart < this.selectedIndex) {
          return segmentStart;
        }
      }
      currentId = parentId;
    }
  }
}

/** Component that displays the current search query */
class SearchLine implements Component, Focusable {
  focused = false;
  private treeList: TreeList;

  constructor(treeList: TreeList) {
    this.treeList = treeList;
  }

  invalidate(): void {}

  render(width: number): string[] {
    if (width <= 0) return [""];

    const query = this.treeList.getSearchQuery();
    const line = query
      ? `  ${theme.fg("muted", "Type to search:")} ${theme.fg("accent", query)}`
      : `  ${theme.fg("muted", "Type to search:")} `;
    if (!this.focused) return [truncateToWidth(line, width)];

    const content = truncateToWidth(line, Math.max(0, width - 1));
    return [`${content}${CURSOR_MARKER}\x1b[7m \x1b[27m`];
  }

  handleInput(_keyData: string): void {}
}

/** Component that renders tree help as semantic rows with chunk-aware wrapping */
class TreeHelp implements Component {
  invalidate(): void {}

  render(width: number): string[] {
    const items = TREE_HELP_ITEMS.map(({ keys, label, labelFirst }) => {
      const text = formatHelpKeys(keys);
      if (!text) return label;
      return labelFirst ? `${label} ${text}` : `${text} ${label}`;
    });

    const availableWidth = Math.max(1, width);
    const indent = "  ";
    const separator = " · ";
    const lines: string[] = [];
    let currentLine = "";

    for (const item of items) {
      const candidate = currentLine
        ? `${currentLine}${separator}${item}`
        : visibleWidth(`${indent}${item}`) <= availableWidth
          ? `${indent}${item}`
          : item;
      if (!currentLine || visibleWidth(candidate) <= availableWidth) {
        currentLine = candidate;
        continue;
      }

      lines.push(...wrapTextWithAnsi(currentLine.trimEnd(), availableWidth));
      currentLine = visibleWidth(`${indent}${item}`) <= availableWidth ? `${indent}${item}` : item;
    }

    if (currentLine) {
      lines.push(...wrapTextWithAnsi(currentLine.trimEnd(), availableWidth));
    }

    return lines.map((line) => theme.fg("muted", line));
  }
}

const TREE_HELP_ITEMS: Array<{ keys: Keybinding[]; label: string; labelFirst?: boolean }> = [
  { keys: ["tui.select.up", "tui.select.down"], label: "move" },
  { keys: ["tui.editor.cursorLeft", "tui.editor.cursorRight"], label: "page" },
  { keys: ["app.tree.foldOrUp", "app.tree.unfoldOrDown"], label: "branch" },
  { keys: ["app.message.copy"], label: "copy" },
  {
    keys: ["app.tree.filter.default", "app.tree.filter.userOnly", "app.tree.filter.all"],
    label: "filters",
    labelFirst: true,
  },
  { keys: ["app.tree.filter.cycleForward", "app.tree.filter.cycleBackward"], label: "cycle", labelFirst: true },
];

function formatHelpKeys(keybindings: Keybinding[]): string {
  const keys: string[] = [];
  for (const keybinding of keybindings) {
    const key = getKeybindings().getKeys(keybinding)[0];
    if (key !== undefined) keys.push(key);
  }
  if (keys.length === 0) return "";

  return formatKeyText(compactRawKeys(keys))
    .replace(/\bpageUp\b/g, "pgup")
    .replace(/\bpageDown\b/g, "pgdn")
    .replace(/\bup\b/g, "↑")
    .replace(/\bdown\b/g, "↓")
    .replace(/\bleft\b/g, "←")
    .replace(/\bright\b/g, "→");
}

function compactRawKeys(keys: string[]): string {
  if (keys.length === 1) return keys[0]!;

  const parts = keys.map((key) => {
    const separatorIndex = key.lastIndexOf("+");
    return separatorIndex === -1
      ? { prefix: "", suffix: key }
      : { prefix: key.slice(0, separatorIndex + 1), suffix: key.slice(separatorIndex + 1) };
  });
  const prefix = parts[0]!.prefix;
  return prefix && parts.every((part) => part.prefix === prefix)
    ? `${prefix}${parts.map((part) => part.suffix).join("/")}`
    : keys.join("/");
}

/**
 * Component that renders a session tree selector for navigation
 */
export class TreeSelectorComponent extends Container implements Focusable {
  private treeList: TreeList;
  private searchLine: SearchLine;
  public onCopy?: (text: string | undefined) => void;

  // Focusable implementation - propagate to the active input for IME cursor positioning
  private _focused = false;
  get focused(): boolean {
    return this._focused;
  }
  set focused(value: boolean) {
    this._focused = value;

    this.searchLine.focused = value;
  }
  constructor(
    tree: SessionTreeNode[],
    currentLeafId: string | null,
    terminalHeight: number,
    onSelect: (entryId: string) => void,
    onCancel: () => void,
    initialSelectedId?: string,
    initialFilterMode?: FilterMode,
  ) {
    super();

    const maxVisibleLines = Math.max(5, Math.floor(terminalHeight / 2));

    this.treeList = new TreeList(tree, currentLeafId, maxVisibleLines, initialSelectedId, initialFilterMode);
    this.treeList.onSelect = onSelect;
    this.treeList.onCancel = onCancel;
    this.treeList.onCopy = (text) => this.onCopy?.(text);
    this.searchLine = new SearchLine(this.treeList);

    this.addChild(new Spacer(1));
    this.addChild(new DynamicBorder());
    this.addChild(new Text(theme.bold("  Session Tree"), 1, 0));
    this.addChild(new TreeHelp());
    this.addChild(this.searchLine);
    this.addChild(new DynamicBorder());
    this.addChild(new Spacer(1));

    this.addChild(this.treeList);
    this.addChild(new Spacer(1));
    this.addChild(new DynamicBorder());
  }
  readonly capturesViewportInput = true;
  handleInput(keyData: string): void {
    this.treeList.handleInput(keyData);
  }
}
