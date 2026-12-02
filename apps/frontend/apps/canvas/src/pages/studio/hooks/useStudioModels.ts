import { useQuery } from "@tanstack/react-query";
import { createContext, createElement, type ReactNode, useContext } from "react";

import { canvasQueries } from "@/queries/canvas";

function configuredOrFirst(models: ReadonlyArray<{ id: string }>, configuredId: string) {
  return models.some((model) => model.id === configuredId) ? configuredId : (models[0]?.id ?? "");
}

export function useStudioModelsData(projectId: string) {
  const modelsQuery = useQuery(canvasQueries.studioModels(projectId));
  const settingsQuery = useQuery(canvasQueries.canvasSettings());
  const models = modelsQuery.data ?? { image: [], text: [], video: [], storyboard: [] };
  const defaults = settingsQuery.data?.defaults ?? {};
  return {
    ...models,
    defaults,
    loading: modelsQuery.isPending,
    modelsError: modelsQuery.error,
    settingsError: settingsQuery.error,
    defaultImageModelId: configuredOrFirst(models.image, defaults.image?.provider_id ?? ""),
    defaultTextModelId: configuredOrFirst(models.text, defaults.inference?.provider_id ?? ""),
    defaultVideoModelId: configuredOrFirst(models.video, defaults.video?.provider_id ?? ""),
    defaultStoryboardModelId: configuredOrFirst(models.storyboard, defaults.inference?.provider_id ?? ""),
  };
}

const StudioModelsContext = createContext<ReturnType<typeof useStudioModelsData> | null>(null);

export function StudioModelsProvider({ children, projectId }: { children: ReactNode; projectId: string }) {
  const value = useStudioModelsData(projectId);
  return createElement(StudioModelsContext.Provider, { value }, children);
}

export function useStudioModels() {
  const value = useContext(StudioModelsContext);
  if (!value) throw new Error("useStudioModels must be used within StudioModelsProvider");
  return value;
}
