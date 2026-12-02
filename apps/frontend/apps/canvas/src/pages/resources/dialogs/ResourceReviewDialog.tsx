import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";

import { type AssetReviewItem, AssetReviewDialog } from "@/components/AssetReviewDialog/index";
import { resource } from "@/domain";
import { canvasQueries } from "@/queries/canvas";
import { latestAssetReview } from "@/utils/assetReview";
import t from "@/utils/i18n";

export function ResourceReviewDialog({
  items,
  projectId,
  onClose,
  onSuccess,
}: {
  items: resource.Resource[];
  projectId: string;
  onClose: () => void;
  onSuccess: () => void;
}) {
  const reviewQuery = useQuery(
    canvasQueries.resourceReview(
      projectId,
      items.map((item) => item.ResourceID),
    ),
  );
  const assets = useMemo<AssetReviewItem[]>(
    () =>
      (reviewQuery.data ?? []).flatMap((group) =>
        group.Items.flatMap((file) =>
          file.CurrentAssetID
            ? [
                {
                  assetId: file.CurrentAssetID,
                  review: latestAssetReview(file.Reviews),
                },
              ]
            : [],
        ),
      ),
    [reviewQuery.data],
  );

  return (
    <AssetReviewDialog
      error={reviewQuery.error instanceof Error ? reviewQuery.error.message : ""}
      items={assets}
      loading={reviewQuery.isPending}
      materialName={items[0]?.Type === resource.ResourceType.AUDIO ? t("音频素材") : t("形象素材")}
      onClose={onClose}
      onPartialSuccess={async () => {
        await reviewQuery.refetch();
      }}
      onRetry={() => void reviewQuery.refetch()}
      onSuccess={() => {
        onSuccess();
        onClose();
      }}
      projectId={projectId}
      visible={Boolean(items.length)}
    />
  );
}
