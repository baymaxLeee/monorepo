import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

import { app, BrowserWindow, dialog, shell } from "electron";

// Keep Electron in pre-ready startup until main has registered the real app:// scheme.
const mainLoaded = Promise.withResolvers();

async function run() {
  app.setActivationPolicy("prohibited");
  app.on("browser-window-created", (_event, window) => {
    // Exercise the real renderer and file input without showing a test window.
    window.show = () => {};
  });
  const directory = await mkdtemp(join(tmpdir(), "electron-local-e2e-"));
  const workspace = join(directory, "project");
  await mkdir(workspace);
  await writeFile(
    join(workspace, "nested-node.cjs"),
    `const assert = require("node:assert/strict");
assert.equal(process.versions.electron, undefined, "workspace node must be standalone");
require("node:child_process").execFileSync(process.execPath, ["-e", "process.stdout.write('agent content')"], {
  env: {}, stdio: "inherit"
});`,
  );
  let calls = 0;
  const permissionPrompts = [];
  let delegateNext = false;
  let reviewNext = false;
  let childAsked = false;
  let rootAsked = false;
  let rootFollowedUp = false;
  let childStartedCommand = false;
  let childReported = false;
  const choice = "Create the marker";
  const assignment = "Confirm the requested marker action with me, then report the outcome to me with send_message.";
  const childQuestion = "Which action should I take?";
  const parentAnswer = "The user selected the marker. Create it now.";
  let parentReusedRule = false;
  const approvedCommand = {
    command: "touch approved-rule.txt",
    sandbox_permissions: "require_escalated",
    prefix_rule: ["touch", "approved-rule.txt"],
  };
  let rejectToken = false;
  let offline = true;
  let handshakes = 0;
  let grant,
    exchanges = 0,
    revocations = 0;
  const server = createServer(async (request, response) => {
    if (request.url === "/") {
      response.setHeader("Content-Type", "text/html");
      response.end("<!doctype html><title>Desktop smoke fixture</title><h1>Local execution integration</h1>");
      return;
    }
    response.setHeader("Content-Type", "application/json");
    if (request.url === "/api/iam-server/session/active-workspace") return response.writeHead(403).end("{}");
    if (request.url === "/api/iam-server/logout") {
      assert.equal(request.headers.cookie, "refresh_token=rotated");
      revocations++;
      response.end("{}");
      return;
    }
    if (request.url === "/api/iam-server/refresh") {
      assert.equal(request.headers.cookie, "refresh_token=fixture-refresh");
      response.setHeader("Set-Cookie", "refresh_token=rotated; HttpOnly; Path=/api/iam-server");
      response.end(
        JSON.stringify({
          accessToken: "renewed-token",
          expiresAt: "2099-01-01T00:00:00Z",
          user: { id: "smoke-user", activeWorkspace: { tenantId: "test", workspaceId: "workspace", status: "active" } },
        }),
      );
      return;
    }
    if (request.url === "/api/iam-server/login/native") {
      let body = "";
      for await (const chunk of request) body += chunk;
      const exchange = JSON.parse(body);
      assert.equal(exchange.code, "a".repeat(43));
      assert.equal(exchange.redirect_uri, grant.get("redirect_uri"));
      assert.equal(exchange.client_id, "comer");
      assert.equal(exchange.grant_type, "authorization_code");
      assert.equal(
        createHash("sha256").update(exchange.code_verifier).digest("base64url"),
        grant.get("code_challenge"),
      );
      exchanges++;
      response.setHeader("Set-Cookie", "refresh_token=fixture-refresh; HttpOnly; Path=/api/iam-server; SameSite=Lax");
      response.end(
        JSON.stringify({
          accessToken: "fixture-token",
          expiresAt: "2099-01-01T00:00:00Z",
          user: { id: "smoke-user", activeWorkspace: { tenantId: "test", workspaceId: "workspace", status: "active" } },
        }),
      );
      return;
    }
    if (request.url === "/api/iam-server/me") {
      handshakes++;
      if (offline) return response.writeHead(503).end();
      if (rejectToken && request.headers.authorization !== "Bearer renewed-token") return response.writeHead(401).end();
      response.end(
        JSON.stringify({
          id: "smoke-user",
          activeWorkspace: { tenantId: "test", workspaceId: "workspace", status: "active" },
        }),
      );
      return;
    }
    if (request.url === "/api/ai-gateway-server/models/provider") {
      response.end(
        JSON.stringify({
          providerId: "provider",
          binding: "a".repeat(64),
          supportsImageInput: true,
          model: "fixture",
          contextWindow: 100000,
          maxOutputTokens: 4096,
        }),
      );
      return;
    }
    if (request.url === "/api/ai-gateway-server/models/provider/responses") {
      assert.equal(request.headers.authorization, "Bearer fixture-token");
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk) => {
        body += chunk;
      });
      request.on("end", () => {
        const inference = JSON.parse(body);
        const prompt = JSON.stringify(inference.input);
        const child = prompt.includes("<agent_assignment task_id=");
        const tool = (id, name, input) => ({
          type: "function_call",
          status: "completed",
          id: "fc_" + id,
          call_id: id,
          name,
          arguments: JSON.stringify(input),
        });
        const final = [{ type: "message", id: "msg", role: "assistant" }];
        let content;
        if (calls === 0) {
          assert.ok(inference.tools.some((entry) => entry.name === "load_plugin"));
          assert.ok(!inference.tools.some((entry) => entry.name.startsWith("desktop__")));
          calls++;
          content = [tool("load-desktop", "load_plugin", { id: "desktop@builtin" })];
        } else if (calls === 1) {
          assert.ok(!inference.tools.some((entry) => entry.name === "desktop__status"));
          calls++;
          content = [tool("find-status", "tool_search", { query: "desktop__status" })];
        } else if (calls === 2) {
          const status = inference.tools.find((entry) => entry.name === "desktop__status");
          assert.deepEqual(status?.parameters.properties, {}, "a status query must not opt into screen capture");
          calls++;
          content = [tool("mac-check", "desktop__status", {})];
        } else if (reviewNext) {
          reviewNext = false;
          content = [
            tool("confirm-on-cli", "bash", {
              command: "printf x >> cli-approved.txt",
              sandbox_permissions: "require_escalated",
            }),
          ];
        } else if (delegateNext) {
          delegateNext = false;
          content = [
            tool("delegate", "spawn_agent", { task_name: "smoke_child", message: assignment, fork_turns: "none" }),
          ];
        } else if (child) {
          assert.ok(!inference.tools.some((entry) => entry.name === "ask_user"));
          if (!childAsked) {
            assert.ok(prompt.includes(assignment), "the first worker turn must receive the requested reporting terms");
            childAsked = true;
            content = [tool("child-question", "send_message", { target: "parent", message: childQuestion })];
          } else if (prompt.includes(parentAnswer) && !childStartedCommand) {
            childStartedCommand = true;
            content = [tool("child-rule", "bash", approvedCommand)];
          } else if (childStartedCommand && !childReported) {
            childReported = true;
            content = [tool("child-report", "send_message", { target: "parent", message: "child-rule-finished" })];
          } else content = final;
        } else if (prompt.includes(childQuestion) && !rootAsked) {
          rootAsked = true;
          content = [
            tool("root-question", "ask_user", {
              questions: [
                {
                  id: "action",
                  header: "Action",
                  question: childQuestion,
                  options: [
                    { label: choice, description: "Write the marker file." },
                    { label: "Skip", description: "Leave the workspace as it is." },
                  ],
                },
              ],
            }),
          ];
        } else if (
          rootAsked &&
          !rootFollowedUp &&
          inference.input.some(
            (part) =>
              part.type === "function_call_output" &&
              part.call_id === "root-question" &&
              JSON.stringify(part.output).includes(choice),
          )
        ) {
          rootFollowedUp = true;
          content = [tool("resume-child", "followup_task", { target: "smoke_child", message: parentAnswer })];
        } else if (prompt.includes("child-rule-finished") && !parentReusedRule) {
          parentReusedRule = true;
          content = [tool("parent-rule", "bash", approvedCommand)];
        } else {
          content = calls++ === 3 ? [tool("write", "bash", { command: "node nested-node.cjs > demo.js" })] : final;
        }
        const item = content[0];
        const parts = [
          {
            type: "response.output_item.added",
            output_index: 0,
            item: item.type === "function_call" ? { ...item, arguments: "" } : item,
          },
          item.type === "function_call"
            ? {
                type: "response.function_call_arguments.delta",
                output_index: 0,
                item_id: item.id,
                delta: item.arguments,
              }
            : {
                type: "response.output_text.delta",
                item_id: item.id,
                output_index: 0,
                content_index: 0,
                delta: "done",
              },
          { type: "response.output_item.done", output_index: 0, item },
          {
            type: "response.completed",
            response: {
              id: "r",
              model: "fixture",
              status: "completed",
              usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
            },
          },
        ];
        response.setHeader("Content-Type", "text/event-stream");
        response.end(parts.map((part) => "data: " + JSON.stringify(part) + "\n\n").join(""));
      });
      return;
    }
    response.statusCode = 404;
    response.end("{}");
  });
  await new Promise((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  process.env.COMER_HOME = join(await realpath(directory), ".comer");
  process.env.COMER_PLATFORM_URL = "http://127.0.0.1:" + port;
  dialog.showOpenDialog = async () => ({
    canceled: false,
    filePaths: [workspace],
  });
  dialog.showMessageBox = async (_window, options) => {
    const message = options ?? _window;
    if (message.buttons?.includes("打开系统设置")) permissionPrompts.push(message.message);
    if (message.type === "error") throw new Error(message.detail ?? message.message);
    return { response: 1, checkboxChecked: false };
  };
  const approveLogin = async (href) => {
    const url = new URL(href);
    assert.equal(url.origin, "http://127.0.0.1:" + port);
    assert.equal(url.pathname, "/oauth/authorize");
    grant = url.searchParams;
    assert.equal(grant.get("code_challenge_method"), "S256");
    const callback = new URL(grant.get("redirect_uri"));
    assert.equal(callback.hostname, "127.0.0.1");
    assert.equal(callback.pathname, "/auth/callback");
    callback.search = new URLSearchParams({ state: grant.get("state"), code: "a".repeat(43) }).toString();
    assert.ok((await fetch(callback)).ok);
  };
  shell.openExternal = approveLogin;
  const require = createRequire(import.meta.url);
  assert.equal(app.isReady(), false);
  require(resolve(import.meta.dirname, "../dist/main.cjs"));
  mainLoaded.resolve();
  try {
    assert.equal(app.getName(), "Comer");
    assert.match(process.execPath, /\/Comer\.app\/Contents\/MacOS\/Comer$/);
    const profile = join(process.env.COMER_HOME, "desktop");
    assert.equal(app.getPath("userData"), profile);
    assert.equal(app.getPath("sessionData"), profile);
    assert.equal(app.getPath("logs"), join(profile, "logs"));
    await app.whenReady();
    let window;
    for (let i = 0; i < 100; i++) {
      window = BrowserWindow.getAllWindows()[0];
      if (window && !window.webContents.isLoading() && window.webContents.getURL()) break;
      await delay(50);
    }
    assert.ok(window);
    const execute = (code) => window.webContents.executeJavaScript(code);
    for (let i = 0; i < 100; i++) {
      if (await execute("Boolean(globalThis.desktop)")) break;
      await delay(50);
    }
    assert.equal((await execute("desktop.info()")).localAvailable, true);
    assert.equal(await execute("typeof require"), "undefined");
    assert.equal(await execute("typeof desktop.login"), "function");
    assert.equal((await execute("desktop.refreshSession()")).status, "signed-out");
    const login = await execute("desktop.login()");
    assert.equal(login.accessToken, "fixture-token");
    assert.equal(handshakes, 0, "platform sign-in must not start local execution");
    await assert.rejects(execute('desktop.switchWorkspace("forbidden")'));
    const unavailable = await execute("Promise.allSettled([desktop.listSessions(), desktop.listProjects()])");
    assert.deepEqual(
      unavailable.map((r) => r.status),
      ["rejected", "rejected"],
    );
    assert.equal(handshakes, 1, "concurrent reads must share discovery and handshake");
    assert.equal((await execute("desktop.refreshSession()")).status, "ok");
    assert.equal(handshakes, 1);
    offline = false;
    assert.deepEqual((await execute("desktop.listSessions()")).items, []);
    assert.equal(handshakes, 2);
    assert.equal(JSON.stringify(login).includes("fixture-refresh"), false);
    assert.deepEqual(await window.webContents.session.cookies.get({ name: "refresh_token" }), []);
    assert.equal((await execute("desktop.refreshSession()")).session.accessToken, "fixture-token");
    await assert.rejects(
      execute(`desktop.createSession(${JSON.stringify(workspace)}, "provider", "medium", "ask-for-approval")`),
    );
    assert.equal(await execute("typeof desktop.importLocalPlugin"), "undefined");
    assert.equal(await execute("typeof desktop.listLocalPlugins"), "undefined");
    const selectedWorkspace = await execute("desktop.selectWorkspace()");
    assert.equal(selectedWorkspace, workspace);
    const sessionSnapshot = await execute(
      `desktop.createSession(${JSON.stringify(workspace)}, "provider", "medium", "ask-for-approval")`,
    );
    assert.equal(sessionSnapshot.mode, "local");
    assert.deepEqual((await execute("desktop.listSessions()")).items, []);
    const projectFile = join(sessionSnapshot.workspace, "原件.txt");
    await writeFile(projectFile, "workspace original");
    const externalFile = join(directory, "原件.txt");
    await writeFile(externalFile, "external original");
    // Supply disk-backed File objects through Chromium's actual file input.
    await execute(
      "document.body.appendChild(Object.assign(document.createElement('input'), {type:'file', id:'attachment'}))",
    );
    const debuggerAPI = window.webContents.debugger;
    debuggerAPI.attach();
    const { root } = await debuggerAPI.sendCommand("DOM.getDocument");
    const { nodeId } = await debuggerAPI.sendCommand("DOM.querySelector", {
      nodeId: root.nodeId,
      selector: "#attachment",
    });
    const reference = async (path) => {
      await debuggerAPI.sendCommand("DOM.setFileInputFiles", { nodeId, files: [path] });
      return execute(
        `desktop.referenceFile(${JSON.stringify(sessionSnapshot.id)}, document.querySelector('#attachment').files[0])`,
      );
    };
    assert.equal(await reference(projectFile), "原件.txt");
    const imported = await reference(externalFile);
    assert.equal(await readFile(imported, "utf8"), "external original");
    debuggerAPI.detach();
    assert.equal(window.isVisible(), false);
    assert.deepEqual(permissionPrompts, []);
    await execute("window.nativeEvents = []; desktop.subscribe(e => window.nativeEvents.push(e.type)); true");
    await execute(
      `desktop.send(${JSON.stringify(sessionSnapshot.id)}, [{ type: "text", text: "check Mac permissions and create file" }], ${JSON.stringify(randomUUID())})`,
    );
    let state;
    for (let i = 0; i < 200; i++) {
      state = await execute(`desktop.getSession(${JSON.stringify(sessionSnapshot.id)})`);
      if (state.status !== "running") break;
      await delay(50);
    }
    assert.equal(state.status, "idle", state.error ?? "Local assistant did not finish");
    const check = state.messages.flatMap((message) => message.parts).find((part) => part.toolCallId === "mac-check");
    assert.equal(check?.output?.status, "completed");
    assert.equal("screenHelp" in check.output.data, false);
    assert.deepEqual(
      permissionPrompts,
      check.output.data.accessibility === "denied" ? ["操作 Mac 需要辅助功能权限"] : [],
    );
    assert.equal(await execute("window.nativeEvents.includes('desktop-permission-required')"), false);
    assert.equal(await readFile(join(workspace, "demo.js"), "utf8"), "agent content");
    const file = await execute(`desktop.readFile(${JSON.stringify(sessionSnapshot.id)}, "demo.js")`);
    await execute(
      `desktop.writeFile(${JSON.stringify(sessionSnapshot.id)}, "demo.js", "user edit", ${JSON.stringify(file.hash)})`,
    );
    assert.equal(await readFile(join(workspace, "demo.js"), "utf8"), "user edit");
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );
    await mkdir(join(workspace, "reports", "shots"), { recursive: true });
    await writeFile(join(workspace, "reports", "shots", "check.png"), png);
    const evidence = await execute(`(async () => {
      const file = await desktop.readFile(${JSON.stringify(sessionSnapshot.id)}, "reports/shots/check.png");
      const response = await fetch(file.previewUrl, { credentials: "omit", referrerPolicy: "no-referrer" });
      const blob = await response.blob();
      const bitmap = await createImageBitmap(blob);
      return [response.status, blob.type, blob.size, bitmap.width, bitmap.height];
    })()`);
    assert.deepEqual(evidence, [200, "image/png", png.length, 1, 1]);
    await assert.rejects(
      execute(
        `desktop.writeFile(${JSON.stringify(sessionSnapshot.id)}, "demo.js", "stale", ${JSON.stringify(file.hash)})`,
      ),
    );
    await new Promise((resolve) => {
      window.webContents.once("did-finish-load", resolve);
      window.webContents.reload();
    });
    const restored = await execute(`desktop.getSession(${JSON.stringify(sessionSnapshot.id)})`);
    assert.equal(restored.messages.length, state.messages.length);
    await execute(
      "desktop.setFeedback(" + JSON.stringify(sessionSnapshot.id) + "," + JSON.stringify(state.turnId) + ',"up")',
    );
    const feedback = await execute("desktop.listFeedback(" + JSON.stringify(sessionSnapshot.id) + ")");
    assert.equal(feedback.ratings[state.turnId], "up");
    const parentId = JSON.stringify(sessionSnapshot.id);
    const agent = process.argv.find((arg) => arg.startsWith("--cli=")).slice(6);
    const cliEnv = {
      COMER_HOME: process.env.COMER_HOME,
      COMER_PLATFORM_URL: process.env.COMER_PLATFORM_URL,
      PATH: "/usr/bin:/bin",
    };
    const terminal = spawn(agent, ["resume", sessionSnapshot.id, "--json"], {
      env: cliEnv,
      timeout: 15_000,
    });
    const exited = once(terminal, "close");
    let out = "",
      err = "";
    terminal.stdout.setEncoding("utf8").on("data", (value) => {
      out += value;
    });
    terminal.stderr.setEncoding("utf8").on("data", (value) => {
      err += value;
    });
    const waitFor = async (predicate) => {
      for (let i = 0; i < 150 && terminal.exitCode === null; i++) {
        const frame = out
          .split("\n")
          .slice(0, -1)
          .map((s) => JSON.parse(s))
          .find(predicate);
        if (frame) return frame;
        await delay(50);
      }
      throw new Error("CLI did not receive the expected event " + out + " " + err);
    };
    try {
      const previous = await waitFor((event) => event.type === "history" && event.role === "assistant");
      reviewNext = true;
      await execute("desktop.send(" + parentId + ', [{type:"text",text:"confirm"}], "' + randomUUID() + '")');
      const { binding } = await waitFor(
        (event) => event.type === "interaction" && event.binding.toolCallId === "confirm-on-cli",
      );
      const pending = await execute("desktop.getSession(" + parentId + ")");
      assert.equal(
        pending.interactionBindings.find((item) => item.status === "open").interactionId,
        binding.interactionId,
      );
      await assert.rejects(readFile(join(workspace, "cli-approved.txt")));
      terminal.stdin.write("/choose " + binding.interactionId + " " + binding.approvalOptions.acceptOptionId + "\n");
      await waitFor((event) => event.type === "end" && event.status === "idle");
      terminal.stdin.end("/exit\n");
      assert.equal((await exited)[0], 0, err);
      const frames = out
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      assert.equal(frames.filter((event) => event.type === "history" && event.id === previous.id).length, 1);
      assert.equal(await readFile(join(workspace, "cli-approved.txt"), "utf8"), "x");
      assert.equal((await execute("desktop.getSession(" + parentId + ")")).status, "idle");
    } finally {
      if (terminal.exitCode === null) terminal.kill();
    }
    await assert.rejects(
      execute(
        `desktop.submitInteractionResponse(${parentId}, { sourceSessionId: ${JSON.stringify(`child_${"a".repeat(64)}`)}, interactionId: "missing", subjectRevision: 0, idempotencyKey: "smoke", value: {} })`,
      ),
      /Interaction 来源不属于当前 Session tree/u,
    );
    await execute(
      `window.sessionEvents = []; desktop.subscribe(e => window.sessionEvents.push(e.type === "session-updated" ? e.sessionSnapshot.id : e.sessionId)); true`,
    );
    delegateNext = true;
    await execute(
      `desktop.send(${parentId}, [{ type: "text", text: "Delegate a short task" }], ${JSON.stringify(randomUUID())})`,
    );
    let childFrame;
    let answeredRule = false;
    let questionOwner;
    let firstChildTurn;
    const answer = (binding, value) =>
      execute(
        `desktop.submitInteractionResponse(${parentId}, ${JSON.stringify({
          sourceSessionId: binding.sourceSessionId,
          interactionId: binding.interactionId,
          subjectRevision: binding.subjectRevision,
          idempotencyKey: binding.idempotencyKey,
          value,
        })})`,
      );
    for (let i = 0; i < 200; i++) {
      const parent = await execute(`desktop.getSession(${parentId})`);
      const spawn = parent.messages
        .flatMap((message) => message.parts)
        .find((part) => part.type === "tool-spawn_agent" && part.output?.taskId);
      if (spawn) {
        childFrame = await execute(
          `(async () => { const opened = await desktop.openDelegatedTaskStream(${parentId}, ${JSON.stringify(spawn.output.taskId)}); await desktop.closeDelegatedTaskStream(opened.subscriptionId); return opened.frame; })()`,
        );
        const question = parent.interactionBindings.find(
          (binding) => binding.toolCallId === "root-question" && binding.status === "open",
        );
        if (question && !questionOwner && childFrame.status === "completed") {
          assert.equal(question.sourceSessionId, sessionSnapshot.id);
          assert.doesNotMatch(JSON.stringify(childFrame.messages), /<agent_assignment/);
          assert.equal(childFrame.interactionBindings.filter((binding) => binding.status === "open").length, 0);
          firstChildTurn = childFrame.messages.find((message) =>
            message.parts.some((part) => part.toolCallId === "child-question"),
          )?.id;
          assert.ok(firstChildTurn);
          questionOwner = childFrame.childSessionId;
          await answer(question, { data: { answers: { action: { answers: [choice] } } } });
        }
        const approval = childFrame.interactionBindings.find((binding) => binding.status === "open");
        if (approval && !answeredRule) {
          assert.equal(parent.status, "running", "parent must remain active while child approval is pending");
          assert.deepEqual(approval.request.proposedExecPolicyAmendment, { command: approvedCommand.prefix_rule });
          assert.match(approval.sourceSessionId, /^child_/u);
          await assert.rejects(readFile(join(workspace, "approved-rule.txt")));
          assert.equal(approval.sourceSessionId, questionOwner, "followup must reuse the original child");
          assert.notEqual(approval.assistantMessageId, firstChildTurn, "followup starts a new logical Turn");
          await answer(approval, { optionId: "approve-execpolicy-amendment" });
          answeredRule = true;
        }
        if (
          answeredRule &&
          childFrame.status === "completed" &&
          childFrame.messages.some((message) =>
            message.parts.some((part) => part.type === "text" && part.text === "done"),
          ) &&
          parent.status === "idle"
        )
          break;
      }
      await delay(50);
    }
    assert.equal(
      childFrame?.messages.some((message) =>
        message.parts.some((part) => part.type === "text" && part.text === "done"),
      ),
      true,
    );
    assert.equal(answeredRule, true, "real renderer IPC must answer the source child approval");
    assert.equal(childFrame.status, "completed");
    assert.equal(parentReusedRule, true, "parent must receive the child's explicit report");
    const completed = await execute(`desktop.getSession(${parentId})`);
    assert.equal(completed.status, "idle");
    const reused = completed.messages
      .flatMap((message) => message.parts)
      .find((part) => part.toolCallId === "parent-rule");
    assert.equal(
      reused?.state,
      "output-available",
      "parent must reuse the child-approved rule without another approval",
    );
    assert.equal(await readFile(join(workspace, "approved-rule.txt"), "utf8"), "");
    for (const query of [{}, { workspace: sessionSnapshot.workspace }]) {
      const page = await execute(`desktop.listSessions(${JSON.stringify(query)})`);
      assert.deepEqual(
        page.items.map((item) => item.id),
        [sessionSnapshot.id],
      );
    }
    assert.deepEqual(await execute("Array.from(new Set(window.sessionEvents.filter(Boolean)))"), [sessionSnapshot.id]);
    offline = true;
    assert.equal((await execute('desktop.refreshSession("fixture-token")')).session.accessToken, "renewed-token");
    await assert.rejects(execute("desktop.listSessions()"));
    assert.equal((await execute("desktop.refreshSession()")).status, "ok");
    offline = false;
    rejectToken = true;
    assert.deepEqual(
      (await execute("desktop.listSessions()")).items.map((item) => item.id),
      [sessionSnapshot.id],
    );
    assert.deepEqual(await execute("desktop.listProjects()"), [sessionSnapshot.workspace]);
    assert.equal(exchanges, 1);
    await execute("desktop.logout()");
    assert.equal(revocations, 1);
    assert.equal((await execute("desktop.refreshSession()")).status, "signed-out");
    await assert.rejects(execute("desktop.listSessions()"));

    await rename(workspace, join(directory, "moved-project"));
    // Reverse the order. Only the CLI may open a browser for this authorization.
    rejectToken = false;
    await writeFile(join(directory, "open"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    const signIn = spawn(agent, ["login"], {
      env: { ...cliEnv, PATH: directory + ":" + cliEnv.PATH },
      timeout: 10_000,
    });
    const signedIn = once(signIn, "close");
    for await (const line of createInterface({ input: signIn.stderr })) {
      if (line.startsWith(process.env.COMER_PLATFORM_URL + "/oauth/authorize?")) await approveLogin(line);
    }
    assert.equal((await signedIn)[0], 0);
    assert.equal((await execute("desktop.refreshSession()")).session.accessToken, "fixture-token");
    // A missing project must not become the default for a new conversation on restart.
    assert.deepEqual(await execute("desktop.listProjects()"), []);
    await assert.rejects(
      execute(
        `desktop.createSession(${JSON.stringify(sessionSnapshot.workspace)}, "provider", "medium", "ask-for-approval")`,
      ),
      /请重新选择项目/u,
    );
    assert.equal((await execute(`desktop.getSession(${parentId})`)).workspace, sessionSnapshot.workspace);
    assert.deepEqual(
      (await execute("desktop.listSessions()")).items.map((item) => item.id),
      [sessionSnapshot.id],
    );
    assert.equal(exchanges, 2);
    process.stdout.write("ELECTRON_LOCAL_E2E_PASS\n");
  } catch (error) {
    process.stderr.write(String(error.stack ?? error));
    process.exitCode = 1;
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => {
      server.close(resolve);
    });
    // Test workspaces alone are disposable; the application still executes its
    // ordinary graceful quit path before the harness removes the fixture.
    app.once("will-quit", () => {
      void rm(directory, { recursive: true, force: true });
    });
    app.quit();
  }
}
void run().catch((error) => {
  process.stderr.write(String(error.stack ?? error));
  app.exit(1);
});
await mainLoaded.promise;
