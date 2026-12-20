import { create } from "zustand";

import type { ReportImages } from "../lib/report-images";
import { allowArtifactNavigation } from "./artifactNavigationGuard";

export type ArtifactPreviewState = {
  open: boolean;
  conversationId: string | null;
  documentId: string | null;
  fileId: string | null;
  report?: ReportImages;
  // Bumped on every open so re-opening the same in-place-edited artifact
  // (same id) still forces the panel to refetch the latest revision.
  token: number;
};

export type ImagePreviewRef = {
  version?: string;
  fileId?: string;
  workspacePath?: string;
  documentId?: string;
  inlineUrl?: string;
  filename?: string;
};

export type ImagePreviewState = {
  open: boolean;
  conversationId: string | null;
  images: ImagePreviewRef[];
  index: number;
};

export type ChatUIState = {
  memoryPanelOpen: boolean;
  setMemoryPanelOpen: (open: boolean) => void;
  tracePanelOpen: boolean;
  traceConversationId: string | null;
  traceRunId: string | null;
  traceRefreshKey: number;
  setTraceRun: (conversationId: string, runId: string) => void;
  clearTraceRun: () => void;
  openTracePanel: (conversationId: string) => void;
  setTracePanelOpen: (open: boolean) => void;
  bumpTraceRefresh: () => void;
  artifactPreview: ArtifactPreviewState;
  openArtifactPreview: (conversationId: string, documentId: string) => void;
  openFilePreview: (conversationId: string, fileId: string, report?: ReportImages) => void;
  closeArtifactPreview: () => void;
  imagePreview: ImagePreviewState;
  openImagePreview: (conversationId: string, images: ImagePreviewRef[], index: number) => void;
  closeImagePreview: () => void;
  setImagePreviewIndex: (index: number) => void;
  conversationSummaryUpdate: { id: string; title?: string; updatedAt?: string; seq: number } | null;
  applyConversationSummary: (id: string, update: { title?: string; updatedAt?: string }) => void;
};

const CLOSED_ARTIFACT_PREVIEW: ArtifactPreviewState = {
  open: false,
  conversationId: null,
  documentId: null,
  fileId: null,
  token: 0,
};

const CLOSED_IMAGE_PREVIEW: ImagePreviewState = {
  open: false,
  conversationId: null,
  images: [],
  index: 0,
};

export const useChatStore = create<ChatUIState>()((set) => ({
  memoryPanelOpen: false,
  setMemoryPanelOpen: (memoryPanelOpen) =>
    void (memoryPanelOpen ? allowArtifactNavigation() : Promise.resolve(true)).then((allowed) => {
      if (!allowed) return;
      set({
        memoryPanelOpen,
        ...(memoryPanelOpen
          ? {
              tracePanelOpen: false,
              artifactPreview: CLOSED_ARTIFACT_PREVIEW,
            }
          : {}),
      });
    }),

  tracePanelOpen: false,
  traceConversationId: null,
  traceRunId: null,
  traceRefreshKey: 0,
  setTraceRun: (conversationId, runId) => set({ traceConversationId: conversationId, traceRunId: runId }),
  clearTraceRun: () => set({ traceRunId: null }),
  openTracePanel: (conversationId) =>
    void allowArtifactNavigation().then((allowed) => {
      if (!allowed) return;
      set((state) => ({
        tracePanelOpen: true,
        memoryPanelOpen: false,
        artifactPreview: CLOSED_ARTIFACT_PREVIEW,
        traceConversationId: conversationId,
        traceRunId: state.traceConversationId === conversationId ? state.traceRunId : null,
      }));
    }),
  setTracePanelOpen: (tracePanelOpen) =>
    void (tracePanelOpen ? allowArtifactNavigation() : Promise.resolve(true)).then((allowed) => {
      if (!allowed) return;
      set((state) => ({
        tracePanelOpen,
        ...(tracePanelOpen
          ? {
              memoryPanelOpen: false,
              artifactPreview: CLOSED_ARTIFACT_PREVIEW,
            }
          : {}),
        traceConversationId: tracePanelOpen ? state.traceConversationId : null,
      }));
    }),
  bumpTraceRefresh: () => set((state) => ({ traceRefreshKey: state.traceRefreshKey + 1 })),

  artifactPreview: {
    ...CLOSED_ARTIFACT_PREVIEW,
  },
  openArtifactPreview: (conversationId, documentId) =>
    void allowArtifactNavigation().then((allowed) => {
      if (!allowed) return;
      set((state) => ({
        memoryPanelOpen: false,
        tracePanelOpen: false,
        artifactPreview: {
          open: true,
          conversationId,
          documentId,
          fileId: null,
          token: state.artifactPreview.token + 1,
        },
      }));
    }),
  openFilePreview: (conversationId, fileId, report) =>
    void allowArtifactNavigation().then((allowed) => {
      if (!allowed) return;
      set((state) => ({
        memoryPanelOpen: false,
        tracePanelOpen: false,
        artifactPreview: {
          open: true,
          conversationId,
          documentId: null,
          fileId,
          report,
          token: state.artifactPreview.token + 1,
        },
      }));
    }),
  closeArtifactPreview: () =>
    void allowArtifactNavigation().then((allowed) => {
      if (allowed) set({ artifactPreview: CLOSED_ARTIFACT_PREVIEW });
    }),

  imagePreview: { ...CLOSED_IMAGE_PREVIEW },
  openImagePreview: (conversationId, images, index) =>
    set({
      imagePreview: {
        open: images.length > 0,
        conversationId,
        images,
        index: Math.min(Math.max(index, 0), Math.max(images.length - 1, 0)),
      },
    }),
  closeImagePreview: () =>
    set((state) => ({
      imagePreview: { ...state.imagePreview, open: false },
    })),
  setImagePreviewIndex: (index) =>
    set((state) => ({
      imagePreview: { ...state.imagePreview, index },
    })),

  conversationSummaryUpdate: null,
  applyConversationSummary: (id, update) =>
    set((state) => {
      const previous = state.conversationSummaryUpdate?.id === id ? state.conversationSummaryUpdate : null;
      const title = update.title ?? previous?.title;
      const updatedAt = update.updatedAt ?? previous?.updatedAt;
      if (previous?.title === title && previous?.updatedAt === updatedAt) return state;
      return {
        conversationSummaryUpdate: {
          id,
          ...(title ? { title } : {}),
          ...(updatedAt ? { updatedAt } : {}),
          seq: (state.conversationSummaryUpdate?.seq ?? 0) + 1,
        },
      };
    }),
}));
