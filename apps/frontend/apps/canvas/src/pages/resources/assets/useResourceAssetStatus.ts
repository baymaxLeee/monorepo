import { toast } from "@repo/design-system";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

import { asset, resource } from "@/domain";
import { canvasQueries } from "@/queries/canvas";
import { latestAssetReview } from "@/utils/assetReview";
import t from "@/utils/i18n";

import { cancelResourceAssetGeneration } from "../domain/actions";

export function useResourceAssetStatus({
  files,
  projectId,
  resourceId,
  load,
  onChange,
}: {
  files: resource.ResourceAsset[];
  projectId: string;
  resourceId: string;
  load: (showLoading?: boolean) => Promise<resource.ResourceAsset[] | undefined>;
  onChange: () => void;
}) {
  const [pendingRuns, setPendingRuns] = useState<Map<string, string>>(() => new Map());
  const completedIdsRef = useRef(new Set<string>());
  const runningFiles = files.filter(
    (file) =>
      file.GenerationState?.Status === resource.ResourceAssetGenerationRunStatus.QUEUED ||
      file.GenerationState?.Status === resource.ResourceAssetGenerationRunStatus.RUNNING,
  );
  const polledIds = [...new Set([...runningFiles.map((file) => file.ResourceAssetID), ...pendingRuns.keys()])];
  const statusQuery = useQuery(canvasQueries.resourceGenerationStates(projectId, resourceId, polledIds));
  const statesById = new Map((statusQuery.data ?? []).map((state) => [state.ResourceAssetID, state]));
  const generatingFileIds = new Set(
    polledIds.filter((id) => {
      const state = statesById.get(id);
      return (
        !state ||
        state.Status === resource.ResourceAssetGenerationRunStatus.QUEUED ||
        state.Status === resource.ResourceAssetGenerationRunStatus.RUNNING
      );
    }),
  );
  const generationFailures = new Map<string, { code?: string; message?: string }>();
  for (const file of files) {
    if (file.GenerationState?.Status === resource.ResourceAssetGenerationRunStatus.FAILED) {
      generationFailures.set(file.ResourceAssetID, {
        code: file.GenerationState.ErrorCode,
        message: file.GenerationState.ErrorMessage,
      });
    }
  }
  for (const state of statusQuery.data ?? []) {
    if (state.Status === resource.ResourceAssetGenerationRunStatus.FAILED) {
      generationFailures.set(state.ResourceAssetID, { code: state.ErrorCode, message: state.ErrorMessage });
    }
  }
  const activeRunIds = new Map(
    polledIds.flatMap((id) => {
      const runId =
        statesById.get(id)?.TaskRunID ??
        pendingRuns.get(id) ??
        files.find((file) => file.ResourceAssetID === id)?.GenerationState?.TaskRunID;
      return runId ? [[id, runId] as const] : [];
    }),
  );

  useEffect(() => {
    const completed = (statusQuery.data ?? []).filter(
      (state) =>
        state.Status !== resource.ResourceAssetGenerationRunStatus.QUEUED &&
        state.Status !== resource.ResourceAssetGenerationRunStatus.RUNNING &&
        !completedIdsRef.current.has(state.ResourceAssetID),
    );
    if (!completed.length) return;
    for (const state of completed) completedIdsRef.current.add(state.ResourceAssetID);
    setPendingRuns((current) => {
      const next = new Map(current);
      for (const state of completed) next.delete(state.ResourceAssetID);
      return next;
    });
    void load();
    onChange();
  }, [load, onChange, statusQuery.data, statusQuery.dataUpdatedAt]);

  const reviewAssetIds = files.flatMap((file) => {
    const status = latestAssetReview(file.Reviews)?.Status;
    return file.CurrentAssetID &&
      (status === asset.AssetReviewStatus.SUBMITTING || status === asset.AssetReviewStatus.PROCESSING)
      ? [file.CurrentAssetID]
      : [];
  });
  const reviewsQuery = useQuery(canvasQueries.assetReviews(projectId, reviewAssetIds));
  useEffect(() => {
    if (reviewsQuery.data?.length) void load();
  }, [load, reviewsQuery.dataUpdatedAt]);

  const stopGeneration = async (file: resource.ResourceAsset) => {
    const runId = activeRunIds.get(file.ResourceAssetID);
    if (!runId) return;
    try {
      await cancelResourceAssetGeneration(projectId, resourceId, file.ResourceAssetID, runId);
      setPendingRuns((current) => {
        const next = new Map(current);
        next.delete(file.ResourceAssetID);
        return next;
      });
      void load();
      onChange();
    } catch {
      toast.add({
        type: "error",
        title: t("停止生成失败，请重试"),
      });
    }
  };

  const updateGenerationRun = (id: string, runId?: string) => {
    completedIdsRef.current.delete(id);
    setPendingRuns((current) => {
      const next = new Map(current);
      if (runId) next.set(id, runId);
      else next.delete(id);
      return next;
    });
  };
  return {
    generatingFileIds,
    generationFailures,
    stopGeneration,
    updateGenerationRun,
  };
}
