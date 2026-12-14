import { render, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { expect, test, vi } from "vitest";

vi.mock("react-pdf", async () => {
  const { useEffect } = await import("react");
  return {
    pdfjs: { GlobalWorkerOptions: { workerSrc: "" } },
    Document: ({ children, onLoadSuccess }: { children: ReactNode; onLoadSuccess?: (pdf: unknown) => void }) => {
      useEffect(() => {
        const timer = window.setTimeout(() => onLoadSuccess?.({ numPages: 500 }), 0);
        return () => window.clearTimeout(timer);
      }, []);
      return <div>{children}</div>;
    },
    Page: ({ pageNumber }: { pageNumber: number }) => <div style={{ height: 1000 }}>Page {pageNumber}</div>,
    Thumbnail: ({ pageNumber }: { pageNumber: number }) => <div style={{ height: 220 }}>Thumb {pageNumber}</div>,
  };
});

vi.mock("./HighlightLayer", () => ({ default: () => null }));

import Previewer from "./Previewer";

test("a large PDF mounts only the visible main pages and thumbnail window", async () => {
  const view = render(
    <Previewer file="large.pdf" layout={1} toolbar={false} defaultSidebar="thumbnail" height={900} />,
  );

  await waitFor(() =>
    expect(view.container.querySelectorAll('[data-testid^="pdf-page-wrapper-"]').length).toBeGreaterThan(0),
  );
  const pages = view.container.querySelectorAll('[data-testid^="pdf-page-wrapper-"]');
  const thumbnails = view.container.querySelectorAll('[data-testid^="pdf-thumbnail-item-"]');
  expect(pages.length).toBeLessThan(20);
  expect(thumbnails.length).toBeGreaterThan(0);
  expect(thumbnails.length).toBeLessThan(20);
});
