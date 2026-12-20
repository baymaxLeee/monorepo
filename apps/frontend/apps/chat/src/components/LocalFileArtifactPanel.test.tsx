import type { DesktopBridge } from "@repo/shared/desktop";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createMemoryRouter, Link, RouterProvider } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";

import { LocalFileArtifactPanel } from "./LocalFileArtifactPanel";

afterEach(() => vi.restoreAllMocks());

vi.mock("@repo/editors/code-editor", () => ({
  CodeEditor: ({
    value,
    onChange,
    readOnly,
  }: {
    value: string;
    onChange?: (value: string) => void;
    readOnly?: boolean;
  }) => (
    <textarea
      aria-label={readOnly ? "文件预览" : "文件内容"}
      value={value}
      readOnly={readOnly}
      onChange={(event) => onChange?.(event.target.value)}
    />
  ),
}));

vi.mock("@repo/editors/markdown-editor", () => ({
  MarkdownEditor: ({ value, onChange }: { value: string; onChange: (value: string) => void }) => (
    <textarea aria-label="Markdown 内容" value={value} onChange={(event) => onChange(event.target.value)} />
  ),
}));

it("opens Markdown directly in the editor and saves to the selected workspace file", async () => {
  const writeFile = vi.fn().mockResolvedValue({ hash: "updated" });
  const bridge = {
    readFile: vi.fn(async () => ({
      kind: "text" as const,
      content: "# Original",
      hash: "original",
      mediaType: "text/markdown; charset=utf-8",
    })),
    writeFile,
    subscribe: () => () => {},
  } as unknown as DesktopBridge;
  render(<LocalFileArtifactPanel bridge={bridge} sessionId="session" path="reports/report.md" onClose={vi.fn()} />);
  const editor = await screen.findByRole("textbox", { name: "Markdown 内容" });
  expect((editor as HTMLTextAreaElement).value).toBe("# Original");
  fireEvent.change(editor, { target: { value: "# Updated" } });
  fireEvent.click(screen.getByRole("button", { name: "保存文件" }));
  await screen.findByText("已保存");
  expect(writeFile).toHaveBeenCalledWith("session", "reports/report.md", "# Updated", "original");
});

it("uses the shared artifact UI while reading and saving through the local bridge", async () => {
  const writeFile = vi.fn().mockRejectedValue(new Error("文件已改变"));
  const bridge = {
    readFile: vi.fn(async () => ({
      kind: "text" as const,
      content: "original",
      hash: "original-hash",
      mediaType: "text/plain; charset=utf-8",
    })),
    writeFile,
    subscribe: () => () => {},
  } as unknown as DesktopBridge;
  const router = createMemoryRouter([
    {
      path: "/",
      element: (
        <>
          <Link to="/next">切换会话</Link>
          <LocalFileArtifactPanel bridge={bridge} sessionId="session" path="src/demo.js" onClose={vi.fn()} />
        </>
      ),
    },
    { path: "/next", element: <p>其他会话</p> },
  ]);
  render(<RouterProvider router={router} />);

  const editor = await screen.findByRole("textbox", { name: "文件内容" });
  fireEvent.change(editor, { target: { value: "my draft" } });
  fireEvent.click(screen.getByRole("button", { name: "保存文件" }));
  await screen.findByRole("alert");

  expect(writeFile).toHaveBeenCalledWith("session", "src/demo.js", "my draft", "original-hash");
  expect((editor as HTMLTextAreaElement).value).toBe("my draft");
  fireEvent.click(screen.getByRole("link", { name: "切换会话" }));
  await screen.findByRole("alertdialog");
  fireEvent.click(screen.getByRole("button", { name: "继续编辑" }));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(router.state.location.pathname).toBe("/");
});

it("renders local HTML through the same sandboxed artifact preview", async () => {
  const bridge = {
    readFile: vi.fn(async () => ({
      kind: "text" as const,
      content: "<!doctype html><h1>Local report</h1>",
      hash: "hash",
      mediaType: "text/html; charset=utf-8",
    })),
    subscribe: () => () => {},
  } as unknown as DesktopBridge;

  render(<LocalFileArtifactPanel bridge={bridge} sessionId="session" path="report.html" onClose={vi.fn()} />);

  const frame = await screen.findByTitle("report.html");
  expect(frame.getAttribute("srcdoc")).toContain("Local report");
  expect(frame.getAttribute("sandbox")).toContain("allow-scripts");
});

it("renders a generated local PNG through the Desktop preview capability URL", async () => {
  const bridge = {
    readFile: vi.fn(async () => ({
      kind: "binary" as const,
      previewUrl: "app://platform/__desktop_preview__/00000000-0000-4000-8000-000000000000",
      mediaType: "image/png",
    })),
    subscribe: () => () => {},
  } as unknown as DesktopBridge;

  const view = render(
    <LocalFileArtifactPanel
      bridge={bridge}
      sessionId="session"
      path="generated-media/generated.png"
      onClose={vi.fn()}
    />,
  );

  const image = await screen.findByRole("img", { name: "generated.png" });
  expect(image.getAttribute("src")).toBe("app://platform/__desktop_preview__/00000000-0000-4000-8000-000000000000");
  view.unmount();
});

it("streams a local video through the same shared artifact preview", async () => {
  const previewUrl = "app://platform/__desktop_preview__/00000000-0000-4000-8000-000000000002";
  const bridge = {
    readFile: vi.fn(async () => ({ kind: "binary" as const, previewUrl, mediaType: "video/mp4" })),
    subscribe: () => () => {},
  } as unknown as DesktopBridge;

  const view = render(
    <LocalFileArtifactPanel bridge={bridge} sessionId="session" path="generated-media/movie.mp4" onClose={vi.fn()} />,
  );

  await screen.findByTitle("movie.mp4 · video/mp4");
  expect(view.container.querySelector("video")?.getAttribute("src")).toBe(previewUrl);
});

it("keeps an Office binary out of the text editor and reports that no built-in preview exists", async () => {
  const bridge = {
    readFile: vi.fn(async () => ({
      kind: "binary" as const,
      previewUrl: "app://platform/__desktop_preview__/00000000-0000-4000-8000-000000000001",
      mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    })),
    subscribe: () => () => {},
  } as unknown as DesktopBridge;

  render(<LocalFileArtifactPanel bridge={bridge} sessionId="session" path="reports/report.xlsx" onClose={vi.fn()} />);

  expect(await screen.findByText("暂不支持预览此文件类型")).toBeTruthy();
  expect(screen.queryByRole("textbox")).toBeNull();
});

it("keeps a local draft when the file changes on disk", async () => {
  let notify: Parameters<DesktopBridge["subscribe"]>[0] = () => {};
  const bridge = {
    readFile: vi.fn(async () => ({
      kind: "text" as const,
      content: "original",
      hash: "hash",
      mediaType: "text/plain; charset=utf-8",
    })),
    writeFile: vi.fn(),
    subscribe: vi.fn((listener) => {
      notify = listener;
      return () => {};
    }),
  } as unknown as DesktopBridge;

  render(<LocalFileArtifactPanel bridge={bridge} sessionId="session" path="demo.js" onClose={vi.fn()} />);
  await screen.findByRole("textbox", { name: "文件内容" });
  fireEvent.change(screen.getByRole("textbox", { name: "文件内容" }), { target: { value: "draft" } });
  notify({ type: "files", sessionId: "session", paths: ["demo.js"] });

  expect((await screen.findByRole("alert")).textContent).toContain("草稿已保留");
  expect((screen.getByRole("textbox", { name: "文件内容" }) as HTMLTextAreaElement).value).toBe("draft");
});

it("loads copied screenshots beside the report without a same-turn attachment", async () => {
  const path = "reports/review/report.html";
  const readFile = vi
    .fn()
    .mockResolvedValueOnce({
      kind: "text",
      content: [
        '<img src="shots/01%20panel.png"><img src="./shots/01%20panel.png">',
        '<img src="../private.png"><img src="%2e%2e/private.png"><img src="/private.png">',
        '<img src="https://example.org/x.png"><img src="file:///secret.png"><img src="shots/a.svg">',
      ].join(""),
      hash: "hash",
      mediaType: "text/html; charset=utf-8",
    })
    .mockResolvedValue({
      kind: "binary",
      mediaType: "image/png",
      previewUrl: "app://platform/__desktop_preview__/test",
    });
  const bridge = { readFile, subscribe: () => () => {} } as unknown as DesktopBridge;
  vi.spyOn(globalThis, "fetch").mockResolvedValue({
    ok: true,
    blob: async () => new Blob(["png"], { type: "image/png" }),
  } as Response);
  render(<LocalFileArtifactPanel bridge={bridge} sessionId="session" path={path} onClose={vi.fn()} />);
  const frame = await screen.findByTitle("report.html");
  expect(frame.getAttribute("srcdoc")?.match(/data:image\/png;base64,cG5n/g)).toHaveLength(2);
  expect(frame.getAttribute("sandbox")).toBe("");
  expect(readFile.mock.calls).toEqual([
    ["session", path],
    ["session", "reports/review/shots/01 panel.png"],
  ]);
});

it("reads HTML evidence through the session bridge without passing local capabilities into the page", async () => {
  const previewUrl = "app://platform/__desktop_preview__/00000000-0000-4000-8000-000000000001";
  const readFile = vi
    .fn()
    .mockResolvedValueOnce({
      kind: "text",
      content: '<img src="../screenshots/view.png"><img src="../private.png">',
      hash: "hash",
      mediaType: "text/html",
    })
    .mockResolvedValue({ kind: "binary", mediaType: "image/png", previewUrl });
  const bridge = { readFile, subscribe: () => () => {} } as unknown as DesktopBridge;
  const fetchImage = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue({ ok: true, blob: async () => new Blob(["png"], { type: "image/png" }) } as Response);
  const path = "reports/review.html";
  render(
    <LocalFileArtifactPanel
      bridge={bridge}
      sessionId="session"
      path={path}
      onClose={vi.fn()}
      report={{
        path,
        images: [
          { workspace_path: "screenshots/view.png", file_id: "capture", media_type: "image/png", etag: "version" },
        ],
      }}
    />,
  );
  const frame = await screen.findByTitle("review.html");
  expect(frame.getAttribute("sandbox")).toBe("");
  expect(frame.getAttribute("srcdoc")).toContain("data:image/png;base64,cG5n");
  expect(frame.getAttribute("srcdoc")).not.toContain(previewUrl);
  expect(fetchImage).toHaveBeenCalledExactlyOnceWith(previewUrl, {
    credentials: "omit",
    referrerPolicy: "no-referrer",
  });
  expect(readFile.mock.calls).toEqual([
    ["session", path],
    ["session", "screenshots/view.png"],
  ]);
});
