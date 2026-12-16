import { redirectDocument, type LoaderFunctionArgs } from "react-router-dom";

// UI SDK retains off-page controls for the document lifetime. Isolate each studio.
export function openCanvasStudio({ url }: LoaderFunctionArgs) {
  const root = document.documentElement;
  if (root.dataset.canvasStudioPath && root.dataset.canvasStudioPath !== url.pathname)
    return redirectDocument(url.href);
  root.dataset.canvasStudioPath = url.pathname;
  return null;
}
