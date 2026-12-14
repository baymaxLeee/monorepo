import { createContext, createElement, useContext, useRef, type ReactNode } from "react";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";

import type { MentionIdReplacement } from "@/components/promptEditor";
import { canvasnode } from "@/domain";

import { canvasFromDTO } from "../../canvases/actions";
import { shotFromDTO, storyboardDraftShotFromNode } from "../domain/actions";
import type { CanvasGenerationRuntimeState } from "../domain/generationCancellation";
import { assetFromCanvasNode, projectCanvasNodeAssets } from "../domain/model";
import { presentNode } from "../domain/persistence";
import {
  DEFAULT_STUDIO_VIEW,
  type CanvasGenerationFailure,
  type Shot,
  type StoryboardAsset,
  type StudioView,
} from "../domain/types";
import type { CanvasProjection } from "./streamProjection";

type RawNode = CanvasProjection["nodes"] extends Map<string, infer Node> ? Node : never;
type Task = CanvasProjection["tasks"] extends Map<string, infer Value> ? Value : never;
type Text = CanvasProjection["texts"] extends Map<string, infer Value> ? Value : never;
type Archive = CanvasProjection["archives"] extends Map<string, infer Value> ? Value : never;

const presentationCache = new WeakMap<
  RawNode,
  { task: Task | undefined; text: Text | undefined; value: canvasnode.CanvasNode }
>();

function isPending(task: Task) {
  return (
    task.status === canvasnode.CanvasGenerationStatus.RUNNING ||
    task.status === canvasnode.CanvasGenerationStatus.QUEUED
  );
}

function presentProjectedNode(node: RawNode, task: Task | undefined, text: Text | undefined) {
  const cached = presentationCache.get(node);
  if (cached && cached.task === task && cached.text === text) return cached.value;
  const value = presentNode(node);
  value.ActiveTaskType = task?.task_type;
  if (task && isPending(task)) value.ActiveTaskRunID = task.task_run_id;
  if (value.ActiveTaskRunID) {
    value.Status =
      task?.task_type === canvasnode.CanvasNodeTaskType.ASSETS_MATCH
        ? node.selected_output_id ||
          node.selected_asset_id ||
          node.selected_output_text ||
          node.resource_asset_id ||
          node.resource_id
          ? canvasnode.CanvasNodeStatus.READY
          : canvasnode.CanvasNodeStatus.EMPTY
        : canvasnode.CanvasNodeStatus.GENERATING;
  }
  if (text && text.task_run_id === value.ActiveTaskRunID && (text.status === "running" || text.status === "queued")) {
    value.SelectedOutputText = text.content;
  }
  presentationCache.set(node, { task, text, value });
  return value;
}

function assetsForShot(nodes: canvasnode.CanvasNode[], drafts: Map<string, StoryboardAsset[]>, shotId: string) {
  const draft = drafts.get(shotId);
  if (!draft) return projectCanvasNodeAssets(nodes, shotId);
  const byId = new Map(nodes.map((node) => [node.NodeID, node]));
  return draft.flatMap((item) => {
    if (!item.canvasNodeId) return [item];
    const node = byId.get(item.canvasNodeId);
    return node ? [{ ...item, ...assetFromCanvasNode(node), draftId: item.draftId, targetPort: item.targetPort }] : [];
  });
}

export type CanvasNodeSnapshot = {
  node?: canvasnode.CanvasNode;
  failure?: CanvasGenerationFailure;
  runtimeState?: CanvasGenerationRuntimeState;
};

type ProjectionState = {
  projection?: CanvasProjection;
  canvas?: ReturnType<typeof canvasFromDTO>;
  archives: Archive[];
  graphLoaded: boolean;
  nodeIds: string[];
  nodesById: Map<string, canvasnode.CanvasNode>;
  nodes: canvasnode.CanvasNode[];
  generationFailures: Map<string, CanvasGenerationFailure>;
  generationRuntimeStates: Map<string, CanvasGenerationRuntimeState>;
  nodeSnapshots: Map<string, CanvasNodeSnapshot>;
  storyboardShots: Shot[];
  assetDetails: Map<string, ReturnType<typeof assetFromCanvasNode>>;
};

function deriveProjection(projection: CanvasProjection, previous: ProjectionState): ProjectionState {
  const pendingByNode = new Map([...projection.tasks.values()].filter(isPending).map((task) => [task.node_id, task]));
  const nodes = [...projection.nodes.values()].map((node) => {
    const active = node.active_task_run_id
      ? projection.tasks.get(node.active_task_run_id)
      : pendingByNode.get(node.node_id);
    return presentProjectedNode(node, active, projection.texts.get(node.node_id));
  });
  const nodesById = new Map(nodes.map((node) => [node.NodeID, node]));
  const generationFailures = new Map<string, CanvasGenerationFailure>();
  const generationRuntimeStates = new Map<string, CanvasGenerationRuntimeState>();
  for (const task of projection.tasks.values()) {
    const node = projection.nodes.get(task.node_id);
    if (!node || (node.active_task_run_id && node.active_task_run_id !== task.task_run_id)) continue;
    if (task.task_type === canvasnode.CanvasNodeTaskType.ASSETS_MATCH) continue;
    if (task.status === canvasnode.CanvasGenerationStatus.FAILED) {
      generationFailures.set(task.node_id, {
        taskRunId: task.task_run_id,
        errorCode: task.error_code,
        errorMessage: task.error_message,
        seedanceTaskId: task.seedance_task_id,
      });
    } else if (isPending(task)) {
      generationRuntimeStates.set(task.node_id, {
        taskRunId: task.task_run_id,
        status: task.status,
        providerStatus: task.video_provider_status,
      });
    }
  }
  const nodeSnapshots = new Map<string, CanvasNodeSnapshot>();
  for (const node of nodes) {
    const failure = generationFailures.get(node.NodeID);
    const runtimeState = generationRuntimeStates.get(node.NodeID);
    const prior = previous.nodeSnapshots.get(node.NodeID);
    nodeSnapshots.set(
      node.NodeID,
      prior && prior.node === node && prior.failure === failure && prior.runtimeState === runtimeState
        ? prior
        : { node, failure, runtimeState },
    );
  }
  const assetDetails = new Map(
    nodes.map((node) => {
      const previousDetail = previous.assetDetails.get(node.NodeID);
      return [
        node.NodeID,
        previous.nodesById.get(node.NodeID) === node && previousDetail ? previousDetail : assetFromCanvasNode(node),
      ] as const;
    }),
  );
  const storyboardShots = nodes
    .filter((node) => node.Type === canvasnode.CanvasNodeType.VIDEO_GENERATION)
    .sort(
      (left, right) =>
        (left.StoryboardRank ?? Number.MAX_SAFE_INTEGER) - (right.StoryboardRank ?? Number.MAX_SAFE_INTEGER) ||
        left.CreatedAt.localeCompare(right.CreatedAt) ||
        left.NodeID.localeCompare(right.NodeID),
    )
    .map((node): Shot => {
      const shot = shotFromDTO(node);
      const failure = generationFailures.get(node.NodeID);
      return failure && shot.status !== "generating"
        ? {
            ...shot,
            status: "failed",
            generationErrorCode: failure.errorCode,
            generationErrorMessage: failure.errorMessage,
            generationRequestId: failure.requestId ?? failure.taskRunId,
            generationSeedanceTaskId: failure.seedanceTaskId,
          }
        : shot;
    });
  for (const node of nodes) {
    const draft = storyboardDraftShotFromNode(node);
    if (draft) storyboardShots.push(draft);
  }
  return {
    projection,
    canvas: canvasFromDTO(projection.canvas),
    archives: [...projection.archives.values()].sort(
      (a, b) => b.created_at.localeCompare(a.created_at) || b.task_run_id.localeCompare(a.task_run_id),
    ),
    graphLoaded: true,
    nodeIds: nodes.map((node) => node.NodeID),
    nodesById,
    nodes,
    generationFailures,
    generationRuntimeStates,
    nodeSnapshots,
    storyboardShots,
    assetDetails,
  };
}

export type CanvasLayoutRequest = { requestId: number; seedNodeIds: string[] };

export type StudioState = ProjectionState & {
  studioReady: boolean;
  studioView: StudioView;
  studioViewChanging: boolean;
  assetsPanelOpen: boolean;
  layoutRequest?: CanvasLayoutRequest;
  activeShotId: string;
  assetDrafts: Map<string, StoryboardAsset[]>;
  activeAssets: StoryboardAsset[];
  installProjection: (projection: CanvasProjection) => void;
  setStudioReady: (ready: boolean) => void;
  setStudioView: (view: StudioView) => void;
  setStudioViewChanging: (changing: boolean) => void;
  setAssetsPanelOpen: (open: boolean) => void;
  requestCanvasLayout: (request: CanvasLayoutRequest) => void;
  setActiveShot: (shotId: string) => void;
  beginDraft: (shotId: string) => void;
  updateDraft: (shotId: string, update: (items: StoryboardAsset[]) => StoryboardAsset[]) => void;
  clearDraft: (shotId: string) => void;
  dropShot: (shotId: string) => void;
  getForShot: (shotId: string) => StoryboardAsset[];
  getSnapshot: () => StoryboardAsset[];
  listAll: () => StoryboardAsset[];
  reset: () => void;
  subscribeMentionIdResolved: (listener: (changes: MentionIdReplacement[]) => void) => () => void;
  enqueue: <Value>(mutation: () => Promise<Value>) => Promise<Value>;
};

const emptyProjectionState = (): ProjectionState => ({
  archives: [],
  graphLoaded: false,
  nodeIds: [],
  nodesById: new Map(),
  nodes: [],
  generationFailures: new Map(),
  generationRuntimeStates: new Map(),
  nodeSnapshots: new Map(),
  storyboardShots: [],
  assetDetails: new Map(),
});

export function createStudioStore() {
  let mutationTail = Promise.resolve();
  const mentionListeners = new Set<(changes: MentionIdReplacement[]) => void>();
  return createStore<StudioState>()((set, get) => ({
    ...emptyProjectionState(),
    studioReady: false,
    studioView: DEFAULT_STUDIO_VIEW,
    studioViewChanging: false,
    assetsPanelOpen: true,
    activeShotId: "",
    assetDrafts: new Map(),
    activeAssets: [],
    installProjection: (projection) =>
      set((state) => {
        const derived = deriveProjection(projection, state);
        return {
          ...derived,
          activeAssets: state.activeShotId ? assetsForShot(derived.nodes, state.assetDrafts, state.activeShotId) : [],
        };
      }),
    setStudioReady: (studioReady) => set({ studioReady }),
    setStudioView: (studioView) => set({ studioView }),
    setStudioViewChanging: (studioViewChanging) => set({ studioViewChanging }),
    setAssetsPanelOpen: (assetsPanelOpen) => set({ assetsPanelOpen }),
    requestCanvasLayout: (layoutRequest) => set({ layoutRequest }),
    setActiveShot: (activeShotId) =>
      set((state) => {
        if (state.activeShotId === activeShotId) return state;
        return {
          activeShotId,
          activeAssets: activeShotId ? assetsForShot(state.nodes, state.assetDrafts, activeShotId) : [],
        };
      }),
    beginDraft: (shotId) =>
      set((state) => {
        if (!shotId || state.assetDrafts.has(shotId)) return state;
        const assetDrafts = new Map(state.assetDrafts);
        assetDrafts.set(shotId, assetsForShot(state.nodes, state.assetDrafts, shotId));
        return {
          assetDrafts,
          activeAssets:
            state.activeShotId === shotId ? assetsForShot(state.nodes, assetDrafts, shotId) : state.activeAssets,
        };
      }),
    updateDraft: (shotId, update) => {
      const state = get();
      if (!state.assetDrafts.has(shotId)) return;
      const before = assetsForShot(state.nodes, state.assetDrafts, shotId);
      const next = update(before);
      const assetDrafts = new Map(state.assetDrafts);
      assetDrafts.set(shotId, next);
      set({
        assetDrafts,
        activeAssets:
          state.activeShotId === shotId ? assetsForShot(state.nodes, assetDrafts, shotId) : state.activeAssets,
      });
      const changes = next.flatMap((item) =>
        item.draftId &&
        item.draftId !== item.id &&
        !item.id.startsWith("draft-") &&
        before.some((old) => old.id === item.draftId)
          ? [{ assetId: item.id, draftId: item.draftId }]
          : [],
      );
      if (changes.length) mentionListeners.forEach((listener) => listener(changes));
    },
    clearDraft: (shotId) =>
      set((state) => {
        if (!state.assetDrafts.has(shotId)) return state;
        const assetDrafts = new Map(state.assetDrafts);
        assetDrafts.delete(shotId);
        return {
          assetDrafts,
          activeAssets:
            state.activeShotId === shotId ? assetsForShot(state.nodes, assetDrafts, shotId) : state.activeAssets,
        };
      }),
    dropShot: (shotId) => get().clearDraft(shotId),
    getForShot: (shotId) => assetsForShot(get().nodes, get().assetDrafts, shotId),
    getSnapshot: () => get().activeAssets,
    listAll: () => [...get().assetDrafts.values()].flat(),
    reset: () => set({ activeShotId: "", assetDrafts: new Map(), activeAssets: [] }),
    subscribeMentionIdResolved: (listener) => {
      mentionListeners.add(listener);
      return () => mentionListeners.delete(listener);
    },
    enqueue: (mutation) => {
      const result = mutationTail.then(mutation, mutation);
      mutationTail = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    },
  }));
}

export type StudioStore = ReturnType<typeof createStudioStore>;
const StudioStoreContext = createContext<StudioStore | undefined>(undefined);

export function createActiveAssetSource(store: StudioStore) {
  return {
    getSnapshot: () => store.getState().activeAssets,
    subscribe: (listener: () => void) =>
      store.subscribe((state, previous) => {
        if (state.activeAssets !== previous.activeAssets) listener();
      }),
    subscribeMentionIdResolved: (listener: (changes: MentionIdReplacement[]) => void) =>
      store.getState().subscribeMentionIdResolved(listener),
  };
}

export function StudioStoreProvider({ children, store }: { children: ReactNode; store?: StudioStore }) {
  const storeRef = useRef<StudioStore | null>(null);
  storeRef.current ??= store ?? createStudioStore();
  return createElement(StudioStoreContext.Provider, { value: storeRef.current }, children);
}

export function useStudioStoreApi() {
  const store = useContext(StudioStoreContext);
  if (!store) throw new Error("Missing StudioStoreProvider");
  return store;
}

export function useStudioStore<Value>(selector: (state: StudioState) => Value) {
  return useStore(useStudioStoreApi(), selector);
}

export function useCanvasNodeSnapshot(nodeId: string) {
  return useStudioStore((state) => state.nodeSnapshots.get(nodeId));
}
