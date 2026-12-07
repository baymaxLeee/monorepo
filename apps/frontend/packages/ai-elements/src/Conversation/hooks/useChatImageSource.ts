import { useEffect, useState } from "react";

import type { ImagePreviewRef } from "../store/useChatStore";
import { useDocumentBlobUrl } from "./useDocumentSource";

export function useChatImageSource(
  sessionId: string,
  current: ImagePreviewRef,
  resolveWorkspaceImage?: (path: string) => Promise<string | undefined>,
  maxDim?: number,
) {
  const path = resolveWorkspaceImage && !current.inlineUrl ? current.workspacePath : undefined;
  const source = useDocumentBlobUrl(
    sessionId,
    current.fileId ?? current.documentId ?? null,
    !path && !current.inlineUrl,
    { kind: current.fileId ? "file" : "document", version: current.version, maxDim },
  );
  const [local, setLocal] = useState<{ src?: string; error?: boolean }>({});
  useEffect(() => {
    if (!path || !resolveWorkspaceImage) return;
    let active = true;
    void resolveWorkspaceImage(path).then(
      (src) => {
        if (active) setLocal({ src, error: !src });
      },
      () => {
        if (active) setLocal({ error: true });
      },
    );
    return () => {
      active = false;
    };
  }, [path, resolveWorkspaceImage]);
  return {
    src: current.inlineUrl ?? (path ? local.src : source.blobUrl),
    error: Boolean(path ? local.error : source.error),
  };
}
