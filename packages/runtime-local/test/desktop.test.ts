// Adapted from Vercel, Inc. under Apache-2.0. See packages/agent-plugins/NOTICE.
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { loadTestPlugins } from "@repo/agent-product/testing";
import { expect, it } from "vitest";

import { MacDesktopHost } from "../src/runtime/desktop";
import { browser, defaultLocalPlugins, desktop } from "../src/runtime/local-plugins";

it.runIf(process.platform === "darwin")(
  "uses the bundled Mac binary and helper, and checks privacy permissions before any app access",
  async () => {
    const workspace = await mkdtemp(join(tmpdir(), "desktop-test-"));
    const lifetime = new AbortController();
    const prompts: string[] = [];
    const plugins = await loadTestPlugins(await defaultLocalPlugins(lifetime.signal), {
      signal: lifetime.signal,
      extensions: [
        browser.mount(() => ({
          async start() {
            throw new Error("Unexpected browser");
          },
          async publishScreenshot() {
            throw new Error("Unexpected capture");
          },
          async uploadFiles() {
            throw new Error("Unexpected upload");
          },
        })),
        desktop.mount(
          () =>
            new MacDesktopHost(resolve("dist"), { workspace, controlDirectories: [] }, (permission) =>
              prompts.push(permission),
            ),
        ),
      ],
    });
    async function call(name: string, input: Record<string, unknown> = {}, denied = false) {
      const tool = plugins.manifests.find((item) => item.name === "desktop__" + name)?.tool;
      if (!tool?.execute) throw new Error(name);
      const toolCallId = randomUUID();
      const outcome = (await tool.execute(input as never, {
        toolCallId,
        messages: [],
        context: undefined,
        abortSignal: lifetime.signal,
      })) as { status: string; data: Record<string, unknown> };
      if (denied) {
        expect(outcome.status).toBe("failed");
        expect(JSON.stringify(outcome)).toContain("Accessibility");
        return {};
      }
      expect(outcome.status, name === "status" ? JSON.stringify(outcome) : name).toBe("completed");
      if (name === "screenshot") {
        const projected = await tool.toModelOutput?.({ toolCallId, input, output: outcome } as never);
        expect(projected).toMatchObject({
          type: "content",
          value: [
            { type: "text" },
            { type: "file", mediaType: "image/png", data: { type: "data", data: expect.stringMatching(/^iVBOR/u) } },
          ],
        });
      }
      return outcome.data;
    }
    try {
      const status = await call("status");
      expect(status).toMatchObject({
        platform: "macos",
        accessibility: expect.any(String),
        screenRecording: expect.any(String),
      });
      expect(status).not.toHaveProperty("state_root");
      const program = await plugins.codeMode.tool!.execute!(
        { plugin: "desktop@builtin", js: "return await tools.status()" } as never,
        { toolCallId: randomUUID(), messages: [], context: undefined, abortSignal: lifetime.signal },
      );
      expect(program).toMatchObject({ status: "completed", data: { steps: ["status"], result: status } });
      expect(JSON.stringify(program)).not.toContain("state_root");
      if (status.accessibility !== "granted") {
        await call("snapshot", { app: "Calculator" }, true);
      }
      expect(prompts).toEqual(status.accessibility === "denied" ? ["accessibility"] : []);
      // Only the explicit UI test may open an application or capture its window.
      if (process.env.AGENT_DESKTOP_LIVE !== "1") return;
      expect(status.accessibility, status.accessibilityHelp as string).toBe("granted");
      expect(status.screenRecording, "The live screenshot test requires Screen Recording").toBe("granted");
      const { window } = await call("launch", { app: "com.apple.calculator" });
      expect(window).toMatchObject({ id: expect.any(String), app_name: expect.any(String) });
      const { id: windowId, app_name: app } = window as { id: string; app_name: string };
      const tree = await call("snapshot", { app, windowId });
      expect(tree.window).toMatchObject({ id: windowId });
      expect(tree.ref_count).toBeGreaterThan(0);
      const result = await call("screenshot", { app, windowId });
      expect(result.files).toMatchObject([
        { media_type: "image/png", workspace_path: expect.stringMatching(/^screenshots\//u) },
      ]);
      expect(JSON.stringify(result)).not.toContain("iVBOR");
      const path = (result.files as { workspace_path: string }[])[0]!.workspace_path;
      expect((await readFile(join(workspace, path))).subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    } finally {
      lifetime.abort();
      await plugins.dispose();
      await rm(workspace, { recursive: true, force: true });
    }
  },
  30000,
);
