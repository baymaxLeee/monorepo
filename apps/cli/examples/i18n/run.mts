import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout as delay } from "node:timers/promises";

import { sessionScope, scheduleRefresh } from "@repo/runtime-local/auth";
import type { LocalSessionSnapshot } from "@repo/runtime-local/bridge";
import { LocalClient } from "@repo/runtime-local/client";
import { nativeLogin } from "@repo/runtime-local/native-login";
import { configuredPlatform } from "@repo/runtime-local/platform-url";
import { getToolName, isToolUIPart } from "ai";

import { providers } from "../../src/core/model-registry.ts";
import { collectEvidence, decision, openedTarget } from "./inspection.ts";

const here = import.meta.dirname;
const [model = "deepseek", scenario = "preview"] = process.argv.slice(2);
const external = scenario === "site";
if (external && (!process.env.QA_URL || !process.stdin.isTTY))
  throw new Error("Set QA_URL and use an interactive terminal for site approvals.");
const target = external ? new URL(String(process.env.QA_URL)) : null;
if (
  target &&
  (!["http:", "https:"].includes(target.protocol) || target.username || target.password || target.search || target.hash)
)
  throw new Error("Use a non-sensitive test page with no credentials or parameters.");
if (!["preview", "release", "site"].includes(scenario)) throw new Error("Expected preview, release or site.");
const viewport = external ? "390x750" : "1120x750";
const output = await mkdtemp(join(tmpdir(), "i18n-report-"));
const root = await mkdtemp(join(tmpdir(), "i18n-session-"));
const workspace = join(root, "workspace");
const origin = configuredPlatform().origin;
const controller = new AbortController();
const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(300_000)]);
process.once("SIGINT", () => controller.abort());
process.once("SIGTERM", () => controller.abort());
const start = Date.now();
const elapsed = () => Date.now() - start;
let client: LocalClient | undefined;
let cancelRefresh: (() => void) | undefined;
let session: LocalSessionSnapshot | undefined;
const page = createServer();
const actions: { name: string; allow: boolean; manual: boolean; ms: number }[] = [];
console.log("Evidence:", output);

async function inspect(url: URL) {
  const login = nativeLogin(origin, signal);
  const { accessToken, expiresAt, user } = await login.authenticate();
  const selected = (await providers(origin, accessToken, signal)).find((p) => p.model.startsWith(model));
  if (!selected) throw new Error("No matching enabled model.");
  console.log("If Chrome asks, authorize a new blank tab only. Never share a personal tab with the sample.");
  const connection = await LocalClient.open(
    join(here, "../../dist"),
    join(root, "home"),
    { origin, accessToken, expiresAt },
    (event) => {
      if (event.type === "runtime-error") console.error(event.message);
      if (event.type === "stream" && event.chunk?.type === "tool-input-available")
        console.log(elapsed(), event.chunk.toolName);
    },
    { expectedScope: sessionScope(origin, user)!, signal },
  );
  client = connection;
  function renew(expiry: string) {
    cancelRefresh = scheduleRefresh(Date.parse(expiry), () => {
      void login
        .authenticate()
        .then(async (fresh) => {
          await connection.authorize({ origin, accessToken: fresh.accessToken, expiresAt: fresh.expiresAt });
          if (!signal.aborted) renew(fresh.expiresAt);
        })
        .catch((error) => controller.abort(error));
    });
  }
  renew(expiresAt);
  await connection.call("grantWorkspace", workspace);
  session = await connection.call<LocalSessionSnapshot>("create", {
    workspace,
    providerId: selected.id,
    reasoningEffort: "low",
    authorizationMode: "ask-for-approval",
  });
  const { id } = session;
  console.log(elapsed(), session.model);
  const task = external
    ? "检查登录页，停在登录前。用一次只读 browser_evaluate 核对 html.lang、方向和各控件文字是否放得下。不要读取输入值、URL 或资源地址。若有敏感数据，停止截图。"
    : "打开用户设置，检查设置面板。只使用导航、快照、点击、选择下拉项和截图，禁止执行代码或读取源码。";
  const text = `在 ${url.href} 做国际化巡检。使用 browser_tabs 的 new 操作直接传入该网址，在新标签页里走查，不得导航或操作已有页面。用 browser_resize 设置视口 ${viewport}。用界面切换到 English，${task} 只在英文生效后截一张整屏图。只报告有证据的漏翻、语言标记错误和翻译引起的布局问题。没有就说明检查范围和未发现问题。跳过通用无障碍、页面结构和设计建议。宿主会附图，报告中不要写文件链接。`;
  await connection.call("send", { id, messageId: randomUUID(), parts: [{ type: "text", text }] });
  for (;;) {
    await delay(250, undefined, { signal });
    session = await connection.call<LocalSessionSnapshot>("get", { id });
    if (session.status === "running") continue;
    const pending = session.interactionBindings.find((b) => b.status === "open");
    if (session.status === "waiting" && pending?.approvalOptions) {
      const tools = session.messages.flatMap((m) => m.parts).filter(isToolUIPart);
      const part = tools.find((p) => p.toolCallId === pending.toolCallId && p.state === "approval-requested");
      if (!part) throw new Error("Missing tool for approval.");
      const name = getToolName(part);
      const policy = decision(name, part.input, url, external, openedTarget(session.messages, url));
      let allow = policy === "allow";
      const since = elapsed();
      if (policy === "ask") {
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        try {
          allow = (await rl.question(`Allow ${name} ${JSON.stringify(part.input)}? [y/N] `, { signal })) === "y";
        } finally {
          rl.close();
        }
      }
      actions.push({ name, allow, manual: policy === "ask", ms: elapsed() - since });
      console.log(elapsed(), allow ? "allow" : "deny", name);
      const { sourceSessionId, interactionId, subjectRevision, idempotencyKey, approvalOptions } = pending;
      await connection.call("submitInteractionResponse", {
        id,
        command: {
          sourceSessionId,
          interactionId,
          subjectRevision,
          idempotencyKey,
          value: { optionId: allow ? approvalOptions.acceptOptionId : approvalOptions.declineOptionId },
        },
      });
      continue;
    }
    const { report, images, calls } = collectEvidence(session.messages);
    for (const image of images) await writeFile(join(output, image.file), image.bytes);
    const stats = {
      scenario,
      viewport,
      model: session.model,
      status: session.status,
      ms: elapsed(),
      actions,
      calls,
      screenshots: images.length,
    };
    await writeFile(join(output, "run.json"), JSON.stringify(stats, null, 2) + "\n");
    const evidence = images.map(({ file }) => `![${viewport}](./${file})`).join("\n\n");
    const summary = report.replaceAll(url.origin, external ? "[QA]" : "[local]");
    await writeFile(join(output, "report.md"), [summary, evidence].join("\n\n") + "\n");
    console.log(stats.ms, "ms", summary);
    const succeeded = (name: string) => calls.some((c) => c.name === name && c.status === "completed");
    if (
      session.status !== "idle" ||
      session.error ||
      !report ||
      !images.length ||
      !succeeded("mcp__playwright__browser_take_screenshot") ||
      !succeeded("mcp__playwright__browser_tabs") ||
      !succeeded("mcp__playwright__browser_click") ||
      !succeeded(external ? "mcp__playwright__browser_evaluate" : "mcp__playwright__browser_select_option")
    )
      throw new Error(session.error ?? "Incomplete inspection.");
    return;
  }
}

try {
  await mkdir(workspace);
  if (target) await inspect(target);
  else {
    const html = await readFile(join(here, "settings.html"));
    page.on("request", (req, res) => {
      if (req.url !== "/" + scenario) return void res.writeHead(404).end();
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(html);
    });
    page.listen(0, "127.0.0.1");
    await once(page, "listening");
    const address = page.address();
    if (!address || typeof address === "string") throw new Error("Missing HTTP listener.");
    await inspect(new URL(`http://127.0.0.1:${address.port}/${scenario}`));
  }
} finally {
  cancelRefresh?.();
  controller.abort();
  if (session?.turnId) await client?.call("stop", { id: session.id, expectedTurnId: session.turnId }).catch(() => {});
  await client?.close().catch(() => {});
  page.close();
  await rm(root, { recursive: true, force: true });
}
