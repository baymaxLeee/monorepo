import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
const output = await mkdtemp(join(tmpdir(), "i18n-report-"));
const root = await mkdtemp(join(tmpdir(), "i18n-session-"));
const workspace = output;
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
  console.log(
    "The inspection uses temporary Chrome. Screenshots are included for visual review. Keep sensitive data out of view.",
  );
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
    ? "检查登录页，停在登录前。用一次只读 browser__eval 核对 html.lang、方向和各控件文字是否放得下。不要读取输入值、URL 或资源地址。若有敏感数据，停止截图。"
    : "打开用户设置，在面板里用语言下拉框切换到 English。切换后立即核对语言标记、设置面板文案和按钮尺寸。不要保存、读取源码或运行页面脚本。";
  const text = `在 ${url.href} 做国际化巡检。必须使用隔离的临时窗口，直接用 browser__open_isolated 打开指定网址。${external ? "用界面切换到 English。" : ""}${task} 只在英文生效后截一张整屏图，调用 browser__screenshot 时设置 review: true 看图复核。只报告有证据的漏翻和翻译引起的布局问题。图片不可见时说明缺失的验证。没有就说明检查范围和未发现问题。跳过通用无障碍、页面结构和设计建议。`;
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
    const { report, images, calls, programCalls, settingsCheckedInOneProgram } = collectEvidence(session.messages);
    for (const call of calls) {
      if (call.name === "browser__code_mode") console.log(call.name, call.state, call.steps.join(" → "));
    }
    const stats = {
      scenario,
      model: session.model,
      status: session.status,
      ms: elapsed(),
      programCalls,
      ...(!external && { settingsCheckedInOneProgram }),
      actions,
      calls,
      screenshots: images.length,
    };
    console.log("Browser programs:", programCalls);
    if (!external) console.log("Settings checked in one program:", settingsCheckedInOneProgram);
    await writeFile(join(output, "run.json"), JSON.stringify(stats, null, 2) + "\n");
    const summary = report.replaceAll(url.origin, external ? "[QA]" : "[local]");
    await writeFile(join(output, "report.md"), summary + "\n");
    console.log(stats.ms, "ms", summary);
    const succeeded = (name: string) =>
      calls.some((c) => c.status === "completed" && (c.name === "browser__" + name || c.steps.includes(name)));
    if (
      session.status !== "idle" ||
      session.error ||
      !report ||
      !images.length ||
      images.some((path) => !report.includes("](" + path + ")") && !report.includes("](./" + path + ")")) ||
      !succeeded("screenshot") ||
      !succeeded("open_isolated") ||
      !succeeded("click") ||
      !succeeded(external ? "eval" : "select") ||
      (!external && !calls.some((call) => call.steps.length > 1))
    )
      throw new Error(session.error ?? "Incomplete inspection.");
    return;
  }
}

try {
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
