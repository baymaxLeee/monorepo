import { render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useStorageResource } from "../hooks/useStorageResource";
import {
  reportImageLoader,
  reportImages,
  workspaceReportImageLoader,
  workspaceReportImages,
} from "../lib/report-images";
import { ChatArtifactPreview } from "./ChatArtifactPreview";

vi.mock("../hooks/useStorageResource", () => ({ useStorageResource: vi.fn() }));

beforeEach(() => {
  vi.mocked(useStorageResource).mockReturnValue({
    key: "",
    loading: false,
    retry: vi.fn(),
    onResourceError: vi.fn(),
  });
});

describe("conversation artifact rendering", () => {
  it.each(["text/html", "text/html; charset=utf-8", "Text/HTML"])(
    "renders raw HTML strings with MIME %s without a resource URL",
    (mimeType) => {
      const content = '<!doctype html><h1>Page</h1><script>console.log("ready")</script>';
      render(<ChatArtifactPreview title="Page" filename="page.html" mimeType={mimeType} content={content} />);
      const frame = screen.getByTitle("Page");
      expect(frame.tagName).toBe("IFRAME");
      expect(frame.getAttribute("srcdoc")).toContain(content.slice(content.indexOf("<h1>")));
      expect(frame.getAttribute("srcdoc")).toContain("data-artifact-hidden-scrollbars");
      expect(frame.hasAttribute("src")).toBe(false);
      expect(frame.getAttribute("sandbox")).toContain("allow-scripts");
      expect(frame.getAttribute("sandbox")).not.toContain("allow-same-origin");
    },
  );

  it("loads stored HTML as srcDoc so its internal scrollbars can be hidden without disabling scrolling", () => {
    vi.mocked(useStorageResource).mockReturnValue({
      key: "asset:revision",
      loading: false,
      capability: {
        asset_id: "asset",
        revision_id: "revision",
        url: "https://storage.test/artifacts/page.html?signature=a&expires=1",
        expires_at: "2099-01-01T00:00:00.000Z",
        filename: "page.html",
        media_type: "text/html",
        size_bytes: 100,
      },
      content: "<!doctype html><html><body><main>Stored page</main></body></html>",
      retry: vi.fn(),
      onResourceError: vi.fn(),
    });
    render(
      <ChatArtifactPreview
        asset={{
          assetId: "asset",
          revisionId: "revision",
          owner: {
            kind: "conversation-file",
            authorize: vi.fn(),
            product: "chat",
            conversationId: "conversation",
            fileId: "file",
          },
        }}
        title="Stored page"
        filename="page.html"
        mimeType="text/html"
        content=""
      />,
    );
    expect(useStorageResource).toHaveBeenCalledWith(expect.anything(), true);
    const frame = screen.getByTitle("Stored page");
    expect(frame.hasAttribute("src")).toBe(false);
    expect(frame.getAttribute("srcdoc")).toContain(
      '<base href="https://storage.test/artifacts/page.html?signature=a&amp;expires=1">',
    );
    expect(frame.getAttribute("srcdoc")).toContain("data-artifact-hidden-scrollbars");
    expect(frame.getAttribute("srcdoc")).toContain("Stored page");
  });

  it("renders Markdown table cells through the shared MarkdownEditor", async () => {
    const { container } = render(
      <ChatArtifactPreview
        title="Notes"
        filename="notes.md"
        mimeType="text/markdown"
        content={"| Item | Details |\n| --- | --- |\n| Table | **same parser** |"}
      />,
    );
    await waitFor(() => expect(container.querySelector(".markdown-editor table")).not.toBeNull());
    expect(container.querySelector(".markdown-editor")?.parentElement?.classList.contains("overflow-hidden")).toBe(
      true,
    );
    expect(screen.getByRole("cell", { name: "same parser" })).toBeTruthy();
    expect(container.querySelector("[data-streamdown]")).toBeNull();
  });

  it.each(["script.py", "data.json", "notes.txt"])("uses a read-only CodeEditor for %s", async (filename) => {
    const { container } = render(
      <ChatArtifactPreview title="Source" filename={filename} mimeType="text/plain" content="original source" />,
    );
    await waitFor(() => expect(container.querySelector(".cm-editor")).not.toBeNull());
    expect(container.querySelector(".cm-editor")?.closest(".overflow-hidden")).not.toBeNull();
    expect(container.querySelector(".cm-content")?.textContent).toContain("original source");
    expect(container.querySelector(".cm-content")?.getAttribute("aria-readonly")).toBe("true");
  });
});

const capture = { file_id: "shot", workspace_path: "screenshots/view.png", etag: "1", media_type: "image/png" };
const image = () => Promise.resolve(new Blob(["png"], { type: "image/png" }));

it("combines local report evidence across turns without authorizing arbitrary siblings or conflicting versions", async () => {
  const path = "reports/review.html";
  const data = { ...capture, filename: "view.png", title: "English", updated: false };
  const baseline = { ...capture, file_id: "baseline", workspace_path: "screenshots/zh.png" };
  const messages = [{ id: "prior", role: "assistant" as const, parts: [{ type: "data-file" as const, data }] }];
  const read = vi.fn(image);
  const report = workspaceReportImages(path, messages, { path, images: [baseline] });
  const load = workspaceReportImageLoader(path, report, read);
  render(
    <ChatArtifactPreview
      title="Report"
      filename={path}
      content={
        '<img src="../screenshots/view.png"><img src="../screenshots/zh.png"><img src="../screenshots/other.png"><img src="../screenshots/view.png">'
      }
      imageLoader={load}
    />,
  );
  const frame = await screen.findByTitle("Report");
  expect(frame.getAttribute("srcdoc")?.match(/data:image\/png;base64,cG5n/g)).toHaveLength(3);
  expect(frame.getAttribute("sandbox")).toBe("");
  expect(read.mock.calls).toEqual([[capture.workspace_path], [baseline.workspace_path]]);
  const conflict = workspaceReportImages(path, messages, { path, images: [{ ...capture, etag: "2" }] });
  expect(await workspaceReportImageLoader(path, conflict, read)("../screenshots/view.png")).toBe("");
  expect(read).toHaveBeenCalledTimes(2);
});

it("does not reopen a withdrawn or ambiguous image as an unregistered report resource", async () => {
  const path = "reports/report.html";
  const report = reportImages(path, { paths: new Map([["reports/old.png", null]]), items: [], names: new Map() });
  const read = vi.fn(image);
  const load = workspaceReportImageLoader(path, report, read);
  expect(await load("./old.png")).toBe("");
  expect(read).not.toHaveBeenCalled();
});

it("checks each relative image reference before reusing its cached bytes", async () => {
  const read = vi.fn(image);
  const load = workspaceReportImageLoader("/project/reports/report.md", undefined, read);
  expect(await load("./shots/panel.png")).toBe("data:image/png;base64,cG5n");
  expect(await load("shots/panel.png")).toBe("data:image/png;base64,cG5n");
  for (const path of [
    "/project/reports/shots/panel.png",
    "../reports/shots/panel.png",
    "shots/%2e%2e/%2e%2e/private.png",
    "%2eprivate/info.png",
    "shots%2fpanel.png",
    "file:///project/reports/shots/panel.png",
    "data:image/svg+xml;base64,AAAA",
  ])
    expect(await load(path)).toBe("");
  expect(await load("data:image/png;base64,cG5n")).toBe("data:image/png;base64,cG5n");
  expect(read).toHaveBeenCalledExactlyOnceWith("/project/reports/shots/panel.png");
});

it("renders renamed cloud report images by relative path while keeping unpublished paths contained", async () => {
  const published = vi.fn(image);
  const sibling = vi.fn(image);
  const path = "/workspace/work/report/验收.md";
  const load = reportImageLoader(
    {
      path,
      images: [{ ...capture, workspace_path: "/workspace/work/screenshots/view.png" }],
      blockedPaths: ["/workspace/work/report/assets/old.png"],
    },
    published,
    sibling,
  );
  render(
    <ChatArtifactPreview
      title="验收"
      filename="验收.md"
      content="![Evidence](assets/01-%E8%B5%B0%E6%9F%A5.png)"
      imageLoader={load}
    />,
  );
  await waitFor(() => expect(screen.getByAltText("Evidence").getAttribute("src")).toBe("data:image/png;base64,cG5n"));
  expect(await load("./assets/01-走查.png")).toBe("data:image/png;base64,cG5n");
  for (const src of [
    "assets/old.png",
    "../secrets.png",
    "x/../../other.png",
    ".hidden/image.png",
    "/workspace/work/report/private.png",
    "https://example.org/image.png",
    "assets/x.svg",
  ]) {
    expect(await load(src)).toBe("");
  }
  expect(sibling).toHaveBeenCalledExactlyOnceWith("assets/01-走查.png");
  expect(published).not.toHaveBeenCalled();
  expect(await load("../screenshots/view.png")).toBe("data:image/png;base64,cG5n");
  expect(published).toHaveBeenCalledTimes(1);
});

it("resolves a relative Markdown image in the editor without replacing the source path", async () => {
  const read = vi.fn(image);
  const load = reportImageLoader({ path: "reports/review.md", images: [capture] }, read, vi.fn());
  render(
    <ChatArtifactPreview
      title="Review"
      filename="review.md"
      content="![Evidence](../screenshots/view.png)"
      imageLoader={load}
    />,
  );
  await waitFor(() => expect(screen.getByAltText("Evidence").getAttribute("src")).toBe("data:image/png;base64,cG5n"));
  expect(read).toHaveBeenCalledExactlyOnceWith(capture);
});

it("renders cloud HTML report images without requiring a published image in the message", async () => {
  const read = vi.fn(image);
  const load = reportImageLoader({ path: "review.html", images: [] }, vi.fn(), read);
  render(
    <ChatArtifactPreview
      title="HTML report"
      filename="review.html"
      mimeType="text/html"
      imageLoader={load}
      content={'<img src="assets/01.png"><img src="./assets/01.png"><img src="../other.png">'}
    />,
  );
  const frame = await screen.findByTitle("HTML report");
  const doc = frame.getAttribute("srcdoc")!;
  expect(doc.match(/data:image\/png;base64,cG5n/gu)).toHaveLength(2);
  expect(doc).not.toContain("other.png");
  expect(frame.getAttribute("sandbox")).toBe("");
  expect(read).toHaveBeenCalledExactlyOnceWith("assets/01.png");
});

it("omits denied images from a static HTML preview without exposing a capability", async () => {
  const read = vi.fn(image);
  const relative = vi.fn().mockRejectedValue(new Error("denied"));
  const file = { ...capture, workspace_path: "/workspace/work/screenshots/view.png" };
  const load = reportImageLoader({ path: "/workspace/work/report.html", images: [file] }, read, relative);
  render(
    <ChatArtifactPreview
      title="Evidence"
      filename="report.html"
      imageLoader={load}
      content={
        '<base href="https://example.test"><img src="./screenshots/view.png" srcset="alternate"><img src="/workspace/work/screenshots/view.png"><img src="secret.png"><script>fetch("/")</script>'
      }
    />,
  );
  const frame = await screen.findByTitle("Evidence");
  expect(frame.getAttribute("sandbox")).toBe("");
  const doc = frame.getAttribute("srcdoc")!;
  expect(doc.match(/data:image\/png;base64,cG5n/gu)).toHaveLength(2);
  expect(doc).toContain("default-src 'none'");
  expect(doc).not.toMatch(/secret.png|srcset|<base/u);
  expect(relative).toHaveBeenCalledExactlyOnceWith("secret.png");
  expect(read).toHaveBeenCalledExactlyOnceWith(file);
});

it("rejects unsafe paths and never retries a denied publication as a relative image", async () => {
  const read = vi.fn().mockRejectedValue(new Error("expired"));
  const relative = vi.fn(image);
  const load = reportImageLoader({ path: "report.md", images: [capture] }, read, relative);
  for (const path of [
    "../screenshots/view.png",
    "/screenshots/view.png",
    "//screenshots/view.png",
    "screenshots%2fview.png",
    "file:///private",
    "https://example.test/view.png",
    "screenshots/view.png#foo",
    "../other/view.png",
  ])
    expect(await load(path)).toBe("");
  expect(read).not.toHaveBeenCalled();
  expect(await load("screenshots/view.png")).toBe("");
  expect(read).toHaveBeenCalledExactlyOnceWith(capture);
  expect(relative).not.toHaveBeenCalled();
});
