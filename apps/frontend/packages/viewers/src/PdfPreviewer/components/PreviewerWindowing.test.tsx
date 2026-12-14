import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { createRef, type ReactNode } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import type { PdfPreviewerRef, PdfSelectionPayload } from "../interface";

vi.mock("react-pdf", async () => {
  const { useEffect } = await import("react");
  const pageProxy = {
    getViewport: ({ scale, rotation = 0 }: { scale: number; rotation?: number }) => ({
      width: (rotation % 180 === 0 ? 800 : 1000) * scale,
      height: (rotation % 180 === 0 ? 1000 : 600) * scale,
    }),
  };
  return {
    pdfjs: { GlobalWorkerOptions: { workerSrc: "" } },
    Document: ({ children, onLoadSuccess }: { children: ReactNode; onLoadSuccess?: (pdf: unknown) => void }) => {
      useEffect(() => {
        const timer = window.setTimeout(() => onLoadSuccess?.({ numPages: 500, getPage: async () => pageProxy }), 0);
        return () => window.clearTimeout(timer);
      }, []);
      return <div>{children}</div>;
    },
    Page: ({
      pageNumber,
      scale = 1,
      rotate = 0,
      onLoadSuccess,
      onRenderSuccess,
    }: {
      pageNumber: number;
      scale?: number;
      rotate?: number;
      onLoadSuccess?: (page: unknown) => void;
      onRenderSuccess?: (page: unknown) => void;
    }) => {
      useEffect(() => {
        onLoadSuccess?.(pageProxy);
        onRenderSuccess?.(pageProxy);
      }, [pageNumber, scale, rotate]);
      const height = (rotate % 180 === 0 ? 1000 : 600) * scale;
      return (
        <div data-page-content={pageNumber} style={{ height }}>
          <span>Text page {pageNumber}</span>
        </div>
      );
    },
    Thumbnail: ({ pageNumber }: { pageNumber: number }) => <div style={{ height: 220 }}>Thumb {pageNumber}</div>,
  };
});

import Previewer from "./Previewer";

function installPageGeometry(container: HTMLElement) {
  const original = HTMLElement.prototype.getBoundingClientRect;
  return vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (!container.contains(this) || !this.dataset.pageNumber) {
      return original.call(this);
    }
    const content = this.querySelector<HTMLElement>("[data-page-content]");
    const pageNumber = Number(this.dataset.pageNumber);
    const height = content ? Number.parseFloat(content.style.height) : 240;
    return new DOMRect(0, (pageNumber - 1) * 1016, 800, height);
  });
}

function latestSelection(callback: ReturnType<typeof vi.fn>): PdfSelectionPayload | null {
  return callback.mock.calls.at(-1)?.[0] as PdfSelectionPayload | null;
}

beforeEach(() => {
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    value: vi.fn(),
  });
  Object.defineProperty(Element.prototype, "scrollTo", {
    configurable: true,
    value(this: Element, options: ScrollToOptions) {
      if (options.top !== undefined) this.scrollTop = options.top;
      if (options.left !== undefined) this.scrollLeft = options.left;
      this.dispatchEvent(new Event("scroll"));
    },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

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

test("scrollToHighlight uses the target page layer without waiting for currentPage", async () => {
  const ref = createRef<PdfPreviewerRef>();
  const view = render(
    <Previewer
      ref={ref}
      file="highlight.pdf"
      layout={1}
      toolbar={false}
      autoScrollToFirstHighlight={false}
      highlights={[{ id: "target", regions: [{ pageIndex: 1, left: 10, top: 10, width: 20, height: 5 }] }]}
    />,
  );
  await waitFor(() => expect(view.getByTestId("pdf-page-wrapper-2")).toBeTruthy());
  const target = view.container.querySelector<HTMLElement>('[data-highlight-id="target"]');
  expect(target).toBeTruthy();

  act(() => ref.current?.scrollToHighlight("target"));
  expect(target?.scrollIntoView).toHaveBeenCalledWith({ behavior: "smooth", block: "center" });
});

test("zoom and rotation invalidate measured virtual page offsets", async () => {
  const ref = createRef<PdfPreviewerRef>();
  const view = render(<Previewer ref={ref} file="resize.pdf" layout={1} toolbar={false} />);
  await waitFor(() => expect(view.getByTestId("pdf-page-wrapper-2")).toBeTruthy());
  installPageGeometry(view.container);
  const page2 = view.getByTestId("pdf-page-wrapper-2");
  await waitFor(() => expect(page2.style.transform).toBe("translateY(1032px)"));

  act(() => ref.current?.setScale(2));
  await waitFor(() => expect(view.getByTestId("pdf-page-wrapper-2").style.transform).toBe("translateY(2032px)"));

  act(() => ref.current?.rotate(90));
  await waitFor(() => expect(view.getByTestId("pdf-page-wrapper-2").style.transform).toBe("translateY(1232px)"));
});

test("keeps unmounted regions while the same selection auto-scrolls", async () => {
  const onTextSelect = vi.fn();
  const view = render(<Previewer file="selection.pdf" layout={0.2} toolbar={false} onTextSelect={onTextSelect} />);
  await waitFor(() => expect(view.getByTestId("pdf-page-wrapper-2")).toBeTruthy());
  const page1 = view.getByTestId("pdf-page-wrapper-1");
  const page2 = view.getByTestId("pdf-page-wrapper-2");
  const text1 = page1.querySelector("span")?.firstChild;
  const text2 = page2.querySelector("span")?.firstChild;
  expect(text1).toBeTruthy();
  expect(text2).toBeTruthy();
  vi.spyOn(page1, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 800, 200));
  vi.spyOn(page2, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 216, 800, 200));

  const range = document.createRange();
  range.setStart(text1 as Node, 0);
  range.setEnd(text2 as Node, 6);
  vi.spyOn(range, "getClientRects").mockReturnValue([
    new DOMRect(10, 20, 100, 20),
    new DOMRect(10, 240, 100, 20),
  ] as unknown as DOMRectList);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  await act(async () => {});
  onTextSelect.mockClear();
  selection?.addRange(range);
  await act(async () => {
    document.dispatchEvent(new Event("selectionchange"));
  });
  await waitFor(() => expect(latestSelection(onTextSelect)?.regions.map((region) => region.pageIndex)).toEqual([0, 1]));

  const viewport = view.container.querySelector<HTMLElement>(".overflow-auto");
  expect(viewport).toBeTruthy();
  act(() => {
    viewport!.scrollTop = 20_000;
    fireEvent.scroll(viewport!);
  });
  await waitFor(() => expect(view.queryByTestId("pdf-page-wrapper-1")).toBeNull());
  vi.spyOn(range, "getClientRects").mockReturnValue([] as unknown as DOMRectList);
  fireEvent.mouseUp(document);
  await waitFor(() => {
    const regions = latestSelection(onTextSelect)?.regions ?? [];
    expect(regions.map((region) => region.pageIndex)).toContain(0);
    expect(regions.map((region) => region.pageIndex)).toContain(1);
  });
});

test("shrinking the same live Range removes regions from pages that remain mounted", async () => {
  const onTextSelect = vi.fn();
  const view = render(<Previewer file="shrink.pdf" layout={0.2} toolbar={false} onTextSelect={onTextSelect} />);
  await waitFor(() => expect(view.getByTestId("pdf-page-wrapper-2")).toBeTruthy());
  const page1 = view.getByTestId("pdf-page-wrapper-1");
  const page2 = view.getByTestId("pdf-page-wrapper-2");
  const text1 = page1.querySelector("span")?.firstChild;
  const text2 = page2.querySelector("span")?.firstChild;
  vi.spyOn(page1, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 800, 200));
  vi.spyOn(page2, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 216, 800, 200));
  const range = document.createRange();
  range.setStart(text1 as Node, 0);
  range.setEnd(text2 as Node, 6);
  const rects = vi.spyOn(range, "getClientRects");
  rects.mockReturnValue([new DOMRect(10, 20, 100, 20), new DOMRect(10, 240, 100, 20)] as unknown as DOMRectList);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
  await act(async () => {
    document.dispatchEvent(new Event("selectionchange"));
  });
  await waitFor(() => expect(latestSelection(onTextSelect)?.regions.map((region) => region.pageIndex)).toEqual([0, 1]));

  range.setStart(text2 as Node, 0);
  rects.mockReturnValue([new DOMRect(10, 240, 100, 20)] as unknown as DOMRectList);
  await act(async () => {
    document.dispatchEvent(new Event("selectionchange"));
  });
  await waitFor(() => expect(latestSelection(onTextSelect)?.regions.map((region) => region.pageIndex)).toEqual([1]));
});
