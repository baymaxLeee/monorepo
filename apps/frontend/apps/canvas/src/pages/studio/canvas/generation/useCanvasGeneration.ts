import { toast } from "@repo/design-system";
import { useCallback, useRef, useState } from "react";

import type { canvasnode } from "@/domain";

import { CancelCanvasNodeGeneration, StartCanvasNodeGeneration } from "../../domain/generations";
import { useStudioStore } from "../../store";
import { isDeletedReferenceNode } from "../graph/canvasNodeHelpers";

export function useCanvasGeneration({ canvasId, projectId }: { canvasId: string; projectId: string }) {
  const enqueue = useStudioStore((state) => state.enqueue);
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());
  const pendingRef = useRef(new Set<string>());
  const generateNode = useCallback(
    async (item: canvasnode.CanvasNode) => {
      if (isDeletedReferenceNode(item) || item.ActiveTaskRunID || pendingRef.current.has(item.NodeID)) return;
      pendingRef.current.add(item.NodeID);
      setPending((current) => new Set(current).add(item.NodeID));
      try {
        await enqueue(() =>
          StartCanvasNodeGeneration({ ProjectID: projectId, CanvasID: canvasId, NodeID: item.NodeID }),
        );
      } catch {
        // The API already reports command errors; a rejected command is not a task failure.
      } finally {
        pendingRef.current.delete(item.NodeID);
        setPending((current) => {
          const next = new Set(current);
          next.delete(item.NodeID);
          return next;
        });
      }
    },
    [canvasId, enqueue, projectId],
  );
  const cancelNodeGeneration = useCallback(
    async (item: canvasnode.CanvasNode) => {
      if (isDeletedReferenceNode(item) || !item.ActiveTaskRunID) return;
      try {
        await enqueue(() =>
          CancelCanvasNodeGeneration({
            ProjectID: projectId,
            CanvasID: canvasId,
            NodeID: item.NodeID,
            TaskRunID: item.ActiveTaskRunID!,
          }),
        );
        toast.add({ type: "success", title: "已取消生成" });
      } catch {
        // Keep the SSE task state when the cancellation command is rejected.
      }
    },
    [canvasId, enqueue, projectId],
  );
  return { generateNode, cancelNodeGeneration, textGenerationWaitingNodeIDs: pending };
}
