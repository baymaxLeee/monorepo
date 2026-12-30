import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";

import type { LocalInteractionBinding, LocalSessionSnapshot } from "@repo/runtime-local/bridge";
import { beforeEach, expect, it, vi } from "vitest";

import { getCapabilities, setCapabilities, stripTerminalSequences, visibleWidth, type NativeClipboard } from "#tui";

import { draftParts } from "../src/cli/file-processor.ts";
import { AgentSession } from "../src/core/agent-session.ts";
import { sessionTree } from "../src/core/session-manager.ts";
import { SessionStream, type SessionChunk } from "../src/core/session-stream.ts";
import { SETTINGS_DEFAULTS } from "../src/core/settings-defaults.ts";
import { handleCommand } from "../src/modes/commands.ts";
import { FooterComponent } from "../src/modes/interactive/components/footer.ts";
import { EditorAttachments } from "../src/modes/interactive/editor-attachments.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { cycleSetting, settings } from "../src/modes/interactive/settings.ts";
import {
  theme,
  setTheme,
  setTerminalColors,
  markTerminalColorsPending,
  colorEnabled,
} from "../src/modes/interactive/theme/theme.ts";

beforeEach(() => {
  vi.stubEnv("COMER_HOME", join(tmpdir(), "comer-ui-" + crypto.randomUUID()));
  return () => vi.unstubAllEnvs();
});

const snapshot: LocalSessionSnapshot = {
  id: "session",
  title: "",
  workspace: "/tmp/旅行计划",
  model: "test-model",
  providerId: "ark-chat-deepseek-v4-flash",
  reasoningEffort: "medium",
  authorizationMode: "ask-for-approval",
  mode: "local",
  status: "idle",
  turnId: null,
  error: null,
  updatedAt: "",
  historyCursor: null,
  contextUsage: null,
  branches: [],
  interactionBindings: [],
  pendingInputs: [],
  messages: [],
};

// Inspect composed frames, not the terminal's accumulated writes (which include overwritten rows).
function display(clipboard?: NativeClipboard, outputPad = SETTINGS_DEFAULTS.outputPad) {
  const submit = vi.fn();
  const quit = vi.fn();
  const ui = new InteractiveMode(submit, quit, () => clipboard, {
    ...SETTINGS_DEFAULTS,
    outputPad,
    tuiMode: "regular",
  });
  const screen = ui["renderer"];
  vi.spyOn(screen, "requestRender").mockImplementation(() => {});
  vi.spyOn(screen.terminal, "write").mockImplementation(() => {});
  vi.spyOn(screen.terminal, "setTitle").mockImplementation(() => {});
  vi.spyOn(screen.terminal, "hideCursor").mockImplementation(() => {});
  const respond = vi.fn();
  ui.onResponse = respond;
  const output = new SessionStream(ui);
  ui.onIdle = () => output.present();
  ui.dismiss();
  const read = (width = 80) => {
    const rows = screen.render(width);
    for (const row of rows) expect(visibleWidth(row)).toBeLessThanOrEqual(width);
    return rows.map((row) => stripTerminalSequences(row).trimEnd()).join("\n");
  };
  const key = (value: string) => screen["handleTerminalInput"](value);
  return { ui, quit, output, respond, read, key, submit };
}

it("keeps a static tabby header at the top without a timer, including while editing or resizing", () => {
  vi.useFakeTimers();
  vi.stubEnv("TERM_PROGRAM", "test");
  try {
    const { ui, key, read, submit } = display();
    const original = read();
    ui.showWelcome();
    if (!colorEnabled) {
      expect(read()).toBe(original);
    } else {
      const first = read();
      expect(first.match(/comer v/g)).toHaveLength(1);
      expect(first).toContain("▀");
      expect(first).toContain("ctrl+o more");
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(60_000);
      expect(read()).toEqual(first);
      for (const width of [16, 30, 35, 48, 54, 64, 78, 80, 100, 146]) read(width);
      expect(read(16)).toContain("comer");
      expect(read(16)).not.toContain("▀");
      expect(read()).toEqual(first);
    }
    key("你");
    if (colorEnabled) expect(read()).toContain("comer v");
    expect(read()).toContain("> 你");
    expect(submit).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    key("\x0f");
    expect(read()).toContain("to expand turns and tools");
    key("\x0f");
    if (colorEnabled) expect(read()).toContain("comer v");
    ui.close();
    expect(read()).not.toContain("comer v");
    expect(vi.getTimerCount()).toBe(0);
    const startup = display();
    startup.ui.showWelcome();
    startup.ui.close();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("keeps the cat compact and repaints its fur and wordmark when the theme changes", () => {
  vi.stubEnv("TERM_PROGRAM", "test");
  const { ui } = display();
  const screen = ui["renderer"];
  const rows = vi.spyOn(screen.terminal, "rows", "get").mockReturnValue(41);
  const previous = theme.name;
  try {
    ui.showWelcome();
    const art = () => screen.render(146).filter((line) => line.includes("▀"));
    if (!colorEnabled) {
      expect(art()).toHaveLength(0);
      return;
    }
    setTheme("dark");
    screen.invalidate();
    const first = art();
    expect(first.length).toBeGreaterThan(4);
    expect(first.length).toBeLessThanOrEqual(10);
    expect(first.join("")).toContain(theme.getFgAnsi("accent"));
    expect(first.join("")).toContain(theme.getFgAnsi("success"));
    expect(screen.render(146)).toBe(screen.render(146));
    setTheme("light");
    screen.invalidate();
    expect(art().join("")).toContain(theme.getFgAnsi("accent"));
    expect(art()[0]).not.toEqual(first[0]);
    rows.mockReturnValue(12);
    screen.invalidate();
    expect(art()).toHaveLength(0);
    expect(stripTerminalSequences(screen.render(146).join(""))).toContain("comer v");
  } finally {
    setTheme(previous);
    ui.close();
  }
});

it("reloads editor and session bindings together with their hints without submitting or losing a draft", async () => {
  const home = await mkdtemp(join(tmpdir(), "comer-keys-"));
  const path = join(home, "keybindings.json");
  vi.stubEnv("COMER_HOME", home);
  try {
    await writeFile(path, JSON.stringify({ "app.session.resume": "ctrl+r", "app.tools.expand": "ctrl+e" }));
    const { ui, key, read, submit, output } = display();
    output.state(snapshot);
    expect(read()).toContain("ctrl+e more");
    key("草稿");
    key("\x12");
    expect(submit).toHaveBeenCalledExactlyOnceWith("/resume");
    expect(read()).toContain("> 草稿");
    await writeFile(path, JSON.stringify({ "app.session.tree": "ctrl+r", "app.tools.expand": "ctrl+e" }));
    expect(ui.command("/reload")).toBe(true);
    key("\x12");
    expect(submit).toHaveBeenLastCalledWith("/tree");
    expect(submit).toHaveBeenCalledTimes(2);
    key("\x05");
    expect(read()).toContain("ctrl+e to expand");
    await writeFile(path, "[]");
    ui.command("/reload");
    expect(read()).toContain("Invalid keybindings file");
    key("\x0f");
    expect(read()).toContain("ctrl+o more");
    expect(read()).toContain("> 草稿");
  } finally {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
});

it("keeps consecutive calls distinct and expands all results across live updates and replay", () => {
  const { output, read, key, submit } = display();
  const toolMetadata = { agent: { uiKind: "terminal" } };
  const command = (toolCallId: string, text: string) => ({
    type: "tool-input-available" as const,
    toolName: "bash",
    toolCallId,
    toolMetadata,
    input: { command: text },
  });
  const done = (toolCallId: string) => ({
    type: "tool-output-available" as const,
    toolCallId,
    output: { ok: true, status: "completed", data: { output: "first\n2\n3\n4\n5\nlast", exit_code: 0 } },
  });
  const chunks = [
    { type: "tool-input-start" as const, toolCallId: "a", toolName: "bash" },
    command("a", "pwd"),
    done("a"),
    { type: "start-step" as const },
    command("b", "git status"),
  ];
  output.attach({ sessionSnapshot: snapshot, segment: { id: "live", nextIndex: chunks.length, chunks } });
  const collapsed = read();
  expect(collapsed.match(/\$ /g)).toHaveLength(2);
  expect(collapsed).toContain("git status");
  expect(collapsed).toContain("1 earlier lines");
  expect(collapsed).toContain("ctrl+o");
  expect(collapsed).toContain("pwd");
  expect(collapsed).not.toContain("first");
  key("draft");
  key("\x0f");
  expect(read()).toContain("first");
  expect(read()).toContain("pwd");
  const event = { type: "stream" as const, segmentId: "live", sessionId: snapshot.id };
  output.receive({ ...event, index: chunks.length, chunk: done("b") });
  expect(read().match(/first/g)).toHaveLength(2);
  expect(read()).toContain("Tool output: expanded");
  expect(read().match(/last/g)).toHaveLength(2);
  expect(read(24)).toContain("draft");
  key("\x0f");
  expect(read()).not.toContain("first");
  expect(read()).toContain("pwd");
  key("\r");
  expect(submit).toHaveBeenCalledExactlyOnceWith("draft");

  const replay = display();
  replay.output.attach({
    sessionSnapshot: {
      ...snapshot,
      messages: [
        {
          id: "saved",
          role: "assistant",
          parts: ["pwd", "git status"].map((text, i) => ({
            type: "tool-bash" as const,
            toolCallId: String(i),
            state: "output-available" as const,
            input: { command: text },
            toolMetadata,
            output: done(String(i)).output,
          })),
        },
      ],
    },
    segment: null,
  });
  expect(replay.read()).toBe(read().replace(/\n\n Tool output: collapsed/, ""));
});

it("shows zero context from the new chat through the first turn until usage arrives", () => {
  const { output, ui, read } = display();
  const connect = vi.fn();
  ui.models = [
    {
      id: snapshot.providerId,
      model: snapshot.model,
      context_window_k: 500,
      is_default: true,
      is_enabled: true,
      provider_kind: "chat",
    },
  ];
  new AgentSession(connect, undefined, output).prepare(snapshot);
  const footer = () => read().split("\n").at(-1);
  expect(footer()).toBe("  test-model medium • Request approval • Context 512k 0% used • /tmp/旅行计划");
  expect(read(52).split("\n").at(-1)).toBe("  test-model medium • Request approval • 512k 0%");
  expect(read(44).split("\n").at(-1)).toBe("  test-model medium • Request approval • 0%");
  ui.command("/session");
  expect(read()).toMatch(/Context\n\s*0% used\n/);
  expect(read()).not.toContain("Compaction threshold");
  expect(output.snapshot?.contextUsage).toBeNull();
  expect(connect).not.toHaveBeenCalled();
  const usage = {
    usedTokens: 37,
    contextWindow: 100,
    autoCompactAt: 80,
    estimated: true,
    compacted: false,
    categories: [],
  };
  output.attach({
    sessionSnapshot: { ...snapshot, status: "running", turnId: "r" },
    segment: { id: "s", chunks: [], nextIndex: 0 },
  });
  expect(footer()).toContain("Context 512k 0% used");
  output.receive({
    type: "stream",
    sessionId: snapshot.id,
    segmentId: "s",
    index: 0,
    chunk: { type: "data-context-usage", transient: true, data: usage },
  });
  expect(footer()).toBe("  test-model medium • Request approval • Context 100 used 37.0% • /tmp/旅行计划");
  expect(read(64).split("\n").at(-1)).toBe("  test-model medium • Request approval • Context 100 used 37.0%");
  expect(read(60).split("\n").at(-1)).toBe("  test-model medium • Request approval • 100 37.0%");
  ui.chatContainer.assistant("final line");
  expect(read()).toMatch(/final line\n─/);
  ui.command("/session");
  expect(read()).toContain("~37.0% used  37 / 100 tokens");
  expect(read()).toContain("Compaction threshold  80 tokens");
  expect(read()).not.toMatch(/auto-?compac|\(auto\)|自动压缩/i);
  output.state(snapshot);
  expect(footer()).not.toContain("0% used");
});

it("keeps permissions next to the model without duplicating the title or inventing usage", () => {
  const { ui, output, read, key } = display();
  output.state({ ...snapshot, title: "你好" });
  expect(read()).toMatch(/^>$/m);
  expect(read().split("\n").at(-1)).toBe("  test-model medium • Request approval • /tmp/旅行计划");
  key("草稿");
  for (const width of [80, 36, 24, 60, 100, 18, 16, 32]) {
    const view = read(width);
    expect(view).toMatch(/^> 草稿$/m);
    expect(view).not.toContain("你好");
    if (width >= 36) expect(view.split("\n").at(-1)).toContain("medium • Request approval");
    expect(view.slice(view.indexOf("─")).trim().split("\n")).toHaveLength(4);
  }
  ui["editor"].setPaddingX(2);
  expect(read()).toMatch(/^>   草稿$/m);
  expect(read().split("\n").at(-1)).toMatch(/^    test-model medium •/);
});

it("keeps the workspace, model and live usage legible across pane widths and theme changes", () => {
  const usage = {
    usedTokens: 13312,
    contextWindow: 512000,
    autoCompactAt: 400000,
    estimated: false,
    compacted: false,
    categories: [],
  };
  const state = {
    ...snapshot,
    model: "kimi-k3-1-pro-261024",
    workspace: join(process.env.HOME!, "projects", "monorepo"),
    contextUsage: usage,
    authorizationMode: "full-access" as const,
  };
  let branch = "main";
  const footer = new FooterComponent(() => ({
    state,
    newChat: false,
    model: state.model,
    branch,
    inset: 2,
    quitPending: false,
  }));
  const line = (width: number) => stripTerminalSequences(footer.render(width)[0]!);
  expect(line(120)).toBe(
    "  kimi-k3-1-pro-261024 medium • Full access • Context 512k used 2.6% • ~/projects/monorepo (main)",
  );
  expect(line(80)).toBe("  kimi-k3-1-pro-261024 medium • Full access • Context 512k used 2.6% • monorepo");
  expect(line(70)).toBe("  kimi-k3-1-pro-261024 medium • Full access • Context 512k used 2.6%");
  expect(line(60)).toBe("  kimi-k3-1-pro-261024 medium • Full access • 512k 2.6%");
  for (const width of [16, 20, 32, 40, 55, 80, 100]) {
    if (width >= 20) expect(line(width)).toContain("2.6%");
    expect(line(width)).toContain("Full access");
  }
  branch = "feature/很长的分支名";
  state.workspace = "/很长的上级目录/临时文件夹/旅行计划";
  expect(line(80)).toContain("旅行计划");
  for (let width = 1; width <= 140; width++) {
    const rows = footer.render(width);
    expect(rows).toHaveLength(1);
    expect(visibleWidth(rows[0]!)).toBeLessThanOrEqual(width);
    expect(line(width).trim()).not.toMatch(/^•|•$|•\s*•/);
  }
  const previous = theme.name;
  try {
    for (const name of ["light", "dark"]) {
      setTheme(name);
      const [primary] = footer.render(140);
      expect(primary).toContain(theme.fg("footerModel", "kimi-k3-1-pro-261024 medium"));
      expect(primary).toContain(
        theme.fg("footerWorkspace", "/很长的上级目录/临时文件夹/旅行计划 (feature/很长的分支名)"),
      );
      expect(primary).toContain(theme.fg("footerUsage", "Context 512k used 2.6%"));
      expect(primary).toContain(theme.fg("error", "Full access"));
    }
    for (const [percent, token] of [
      [71, "warning"],
      [91, "error"],
    ] as const) {
      state.contextUsage = { ...usage, usedTokens: percent * 5120 };
      expect(footer.render(140)[0]).toContain(theme.fg(token, "Context 512k used " + percent + ".0%"));
    }
  } finally {
    setTheme(previous);
  }
});

it("keeps long model names and identifiers available on focus, including after a resize", () => {
  const { ui, read, key } = display();
  const model = "长文写作与创意模型（超长上下文增强版）";
  const id = "test-model-long-12345678";
  const choose = vi.fn();
  ui.selectModel(
    ["短名称", model].map((name, i) => ({
      model: name,
      id: i ? id : "base",
      is_default: !i,
      is_enabled: true,
      provider_kind: "chat",
      context_window_k: 500,
    })),
    "base",
    choose,
  );
  expect(read(32)).toContain("default");
  expect(read()).toMatch(/Enter to select · Escape\/Ctrl\+C to cancel/);
  key("\x1b[B");
  for (const width of [36, 80, 24, 100]) {
    const view = read(width).replace(/\s/g, "");
    expect(view).toContain(model);
    expect(view).toContain(id);
  }
  key("\r");
  expect(choose).toHaveBeenCalledExactlyOnceWith(id);
});

it("keeps approval mode colors consistent across the footer, session info and permission picker", async () => {
  const { ui, output, read, key } = display();
  const screen = ui["renderer"];
  const modes = [
    ["ask-for-approval", "Request approval", "success"],
    ["risk-based-approval", "Auto-review", "warning"],
    ["full-access", "Full access", "error"],
  ] as const;
  const previous = theme.name;
  const apply = vi.fn();
  try {
    for (const [authorizationMode] of modes) {
      output.state({ ...snapshot, authorizationMode });
      ui.command("/session");
    }
    await settings("/permissions", snapshot, ui, async () => [], apply);
    setTerminalColors({});
    for (const name of ["system", "dark", "light"]) {
      setTheme(name);
      screen.invalidate();
      if (colorEnabled) expect(new Set(modes.map(([, , token]) => theme.getFgAnsi(token))).size).toBe(3);
      const picker = ui.selectors.dock.render(120).join("\n");
      for (const [authorizationMode, label, color] of modes) {
        const styled = theme.fg(color, label);
        expect(picker).toContain(styled);
        output.state({ ...snapshot, authorizationMode });
        const rows = screen.render(120);
        expect(rows.at(-1)).toContain(styled);
        const info = rows.filter((row) => stripTerminalSequences(row).includes("Permissions: " + label));
        expect(info).toHaveLength(1);
        expect(info[0]).toContain(styled);
      }
    }
    key("j");
    expect(read()).toContain("→ Auto-review");
    key("j");
    key("\r");
    expect(read()).toContain("Allow full access to this computer?");
    key("\x1b");
    expect(apply).not.toHaveBeenCalled();
  } finally {
    markTerminalColorsPending();
    setTheme(previous);
    ui.close();
  }
});

it("clears a dismissed full-access warning and returns to the unchanged draft", async () => {
  const { ui, read, key } = display();
  key("保留草稿");
  const apply = vi.fn();
  await settings("/permissions full-access", snapshot, ui, async () => [], apply);
  expect(read().replace(/\s+/g, " ")).toContain("read, edit, or delete files outside this workspace");
  key("\x1b");
  expect(read()).not.toContain("Enable full access");
  expect(read()).toContain("保留草稿");
  expect(apply).not.toHaveBeenCalled();
});

const binding: LocalInteractionBinding = {
  sourceSessionId: snapshot.id,
  assistantMessageId: "turn",
  toolCallId: "call",
  interactionId: "request",
  subjectRevision: 1,
  idempotencyKey: "key",
  status: "open",
  request: { kind: "question", prompt: "选择偏好" },
};

const permission: LocalInteractionBinding = {
  ...binding,
  sourceSessionId: "child",
  request: {
    kind: "permission-grant",
    prompt: "文件权限申请",
    options: [
      { id: "accept", label: "Allow" },
      { id: "approve-for-session", label: "Allow for session" },
      { id: "decline", label: "Deny" },
    ],
  },
  approvalOptions: { acceptOptionId: "accept", declineOptionId: "decline" },
};

it("refreshes a rejected selection without replaying the live transcript or resubmitting", () => {
  const { output, key, read, respond } = display();
  const chunks = [
    { type: "text-delta" as const, id: "text", delta: "先检查环境" },
    {
      type: "tool-input-available" as const,
      toolName: "request_permissions",
      toolCallId: "call",
      input: { reason: "查看资料" },
    },
  ];
  const active = { ...snapshot, status: "waiting" as const, turnId: "turn", interactionBindings: [permission] };
  const segment = { id: "live", nextIndex: chunks.length, chunks };
  output.attach({ sessionSnapshot: active, segment });
  output.present();
  key("j");
  key("j");
  key("\r");
  output.reportError("选择提交失败");
  const revised = { ...permission, subjectRevision: 2, idempotencyKey: "new-key" };
  output.refresh({ ...active, interactionBindings: [revised] });
  output.present();
  expect(read().match(/先检查环境/g)).toHaveLength(1);
  expect(read().match(/request_permissions/g)).toHaveLength(1);
  expect(read()).toContain("选择提交失败");
  expect(read()).toContain("Needs input");
  expect(read()).toContain("文件权限申请");
  expect(respond).toHaveBeenCalledTimes(1);
  key("j");
  key("\r");
  expect(respond).toHaveBeenLastCalledWith(
    expect.objectContaining({ subjectRevision: 2, idempotencyKey: "new-key", value: { optionId: "accept" } }),
  );
  output.receive({
    type: "stream",
    sessionId: snapshot.id,
    segmentId: segment.id,
    index: 2,
    chunk: { type: "tool-output-available", toolCallId: "call", output: { scope: "turn" } },
  });
  expect(read().match(/request_permissions/g)).toHaveLength(1);
  expect(read()).toContain('"scope": "turn"');
});

it.each([
  ["1", "accept", { optionId: "accept" }],
  ["2", "approve-for-session", { optionId: "accept", data: { scope: "session" } }],
  ["3", "decline", { optionId: "decline" }],
] as const)("submits the exact file permission choice %s once on Enter and through /choose", (digit, id, value) => {
  const { output, respond, read, key } = display();
  output.attach({
    sessionSnapshot: { ...snapshot, status: "waiting", turnId: "turn", interactionBindings: [permission] },
    segment: null,
  });
  output.present();
  key("\r");
  expect(respond).not.toHaveBeenCalled();
  for (let index = 0; index < Number(digit); index++) key("\x1b[B");
  const menu = read();
  key("\r");
  const command = {
    sourceSessionId: "child",
    interactionId: "request",
    subjectRevision: 1,
    idempotencyKey: "key",
    value,
  };
  expect(respond).toHaveBeenCalledExactlyOnceWith(command);
  expect(output.response("/choose request " + id)).toEqual(command);
  expect(menu).toContain("Allow for this turn");
  expect(menu).toContain("Allow for session");
  expect(read()).not.toContain("文件权限申请");
});

it("preserves the session option ID for ordinary approvals", () => {
  const { output, respond, key } = display();
  const approval: LocalInteractionBinding = {
    ...permission,
    request: { ...permission.request, kind: "approval" },
    approvalOptions: { ...permission.approvalOptions!, sessionOptionId: "approve-for-session" },
  };
  output.attach({
    sessionSnapshot: { ...snapshot, status: "waiting", turnId: "turn", interactionBindings: [approval] },
    segment: null,
  });
  output.present();
  key("\x1b[B");
  key("\x1b[B");
  key("\r");
  expect(respond).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ value: { optionId: "approve-for-session" } }),
  );
});

it("explains command-prefix approval in English and preserves its distinct option ID", () => {
  const { output, read, key, respond } = display();
  const id = "approve-execpolicy-amendment";
  const approval: LocalInteractionBinding = {
    ...permission,
    request: {
      kind: "approval",
      prompt: "读取项目文件",
      options: [
        { id: "accept", label: "Allow" },
        { id, label: "允许类似命令" },
        { id: "decline", label: "Deny" },
      ],
    },
  };
  output.attach({
    sessionSnapshot: { ...snapshot, status: "waiting", turnId: "turn", interactionBindings: [approval] },
    segment: null,
  });
  output.present();
  expect(read()).toContain("读取项目文件");
  expect(read()).toContain("Allow once");
  expect(read()).toContain("Allow similar commands");
  expect(read()).not.toContain("允许类似命令");
  key("j");
  key("j");
  key("\r");
  expect(respond).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ value: { optionId: id } }));
});

it("shows the full selected explanation and a way back after deferring a question", () => {
  const { output, respond, read, key } = display();
  const question = "喜欢哪种节奏？";
  const description = "每天只逛一两个地方，留出足够时间休息和拍照。";
  output.attach({
    sessionSnapshot: { ...snapshot, turnId: "turn", status: "waiting", interactionBindings: [binding] },
    segment: {
      id: "segment",
      nextIndex: 1,
      chunks: [
        {
          type: "tool-input-available",
          toolCallId: "call",
          toolName: "ask_user",
          input: { questions: [{ id: "pace", header: "节奏", question, options: [{ label: "慢慢逛", description }] }] },
        },
      ],
    },
  });
  output.present();
  expect(read(36).replace(/\s/g, "")).toContain(description);
  key("\x1b");
  expect(read(36)).toContain("Needs input");
  output.present(true);
  expect(read()).toContain("Choose an answer");
  key("\x1b[B");
  key("\r");
  expect(read()).toContain(question);
  key("\x1b");
  expect(read()).not.toContain("Enter your answer");
  expect(respond).not.toHaveBeenCalled();
});

it("closes the whole questionnaire if another client settles it after a custom answer", () => {
  const { ui, output, respond, read, key } = display();
  const questions = ["地点", "时间"].map((question) => ({
    id: question,
    header: "",
    question,
    options: [{ label: "不限", description: "" }],
  }));
  output.attach({
    sessionSnapshot: { ...snapshot, turnId: "turn", status: "waiting", interactionBindings: [binding] },
    segment: {
      id: "segment",
      nextIndex: 1,
      chunks: [
        {
          type: "tool-input-available",
          toolCallId: "call",
          toolName: "ask_user",
          input: { questions },
        },
      ],
    },
  });
  output.present();
  key("j");
  key("\r");
  key("杭州");
  key("\r");
  expect(read()).toContain("2/2");
  output.receive({
    type: "stream",
    sessionId: snapshot.id,
    segmentId: "segment",
    index: 1,
    chunk: { type: "data-interaction-binding", data: { ...binding, status: "settled" } },
  });
  expect(ui.busy).toBe(false);
  expect(read()).not.toContain("2/2");
  expect(read()).not.toContain("交互已处理");
  expect(respond).not.toHaveBeenCalled();
});

it("inserts editable drop paths and recalls the original attachment order from history", async ({ onTestFinished }) => {
  const root = await mkdtemp(join(tmpdir(), "cli-screen-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const first = join(root, "测试 A.png"),
    last = join(root, "B.JPG");
  await Promise.all([writeFile(first, "a"), writeFile(last, "b")]);
  const { output, read, key, submit } = display();
  output.state(snapshot);
  const drop = (path: string) => key("\x1b[200~" + path + "\x1b[201~");
  key("前");
  drop(first);
  expect(read(140)).toContain("测试 A.png");
  key("\x1f");
  expect(read(140)).not.toContain("测试 A.png");
  drop(last);
  key("后");
  key("\r");
  const line = submit.mock.calls[0]![0];
  expect(draftParts(line, snapshot.workspace)).toEqual([
    { type: "text", text: "前 " },
    { type: "file", path: last },
    { type: "text", text: " 后" },
  ]);
  key("\x1b[A");
  expect(read(140)).toContain("B.JPG");
  key("\r");
  expect(submit).toHaveBeenLastCalledWith(line);
  drop("[Image #1]");
  key("\r");
  expect(submit).toHaveBeenLastCalledWith("[Image #1]");
});
it("pastes only on explicit keys, preferring copied files and keeping plain text inert", async () => {
  const clipboard = {
    getFilePaths: vi.fn(async () => ["/tmp/照片 A.jpg"]),
    getImage: vi.fn(async () => null),
    getText: vi.fn(async () => "/quit\n"),
  };
  const { output, key, read, submit } = display(clipboard);
  output.state(snapshot);
  expect(clipboard.getFilePaths).not.toHaveBeenCalled();
  key("\x16");
  await vi.waitFor(() => expect(read()).toContain("照片 A.jpg"));
  expect(clipboard.getFilePaths).toHaveBeenCalledTimes(1);
  expect(clipboard.getImage).not.toHaveBeenCalled();
  key("\x15");
  clipboard.getFilePaths.mockResolvedValue([]);
  key("\x16");
  await vi.waitFor(() => expect(read()).toContain("/quit"));
  expect(submit).not.toHaveBeenCalled();
});

it("keeps long pasted text and literal markers independent of clipboard paths and restores a failed submission", async () => {
  const clipboard = { getFilePaths: async () => ["/tmp/图.png"], getImage: vi.fn(), getText: vi.fn() };
  const { ui, output, read, key, submit } = display(clipboard);
  output.state(snapshot);
  const paragraph = "段落 [Image #1]\n".repeat(15) + "尾";
  key("\x1b[200~" + paragraph + "\x1b[201~");
  key("\x16");
  await vi.waitFor(() => expect(read()).toContain("图.png"));
  key("\r");
  const line = submit.mock.calls[0]![0];
  expect(draftParts(line, snapshot.workspace)).toEqual([
    { type: "text", text: paragraph + " " },
    { type: "file", path: "/tmp/图.png" },
  ]);
  ui.restore(line, "提交失败");
  expect(read()).toContain("提交失败");
  key("\r");
  expect(submit).toHaveBeenLastCalledWith(line);
});
it("keeps an excessive attachment list editable after the host limit rejects it", () => {
  const { ui, key, submit, read } = display();
  const line = Array(9).fill("@/tmp/图.png").join(" ");
  key("\x1b[200~" + line + "\x1b[201~");
  key("\r");
  expect(() => draftParts(submit.mock.calls[0]![0])).toThrow("A message can have up to 8 attachments.");
  ui.restore(line, "A message can have up to 8 attachments.");
  expect(read()).toContain("A message can have up to 8 attachments.");
  key("\x17");
  key("\r");
  expect(submit.mock.calls[1]![0].length).toBeLessThan(line.length);
});
it("does not present a folded text paste as an image", () => {
  const { output, key, read } = display();
  output.state(snapshot);
  key("\x1b[200~" + "长文本\n".repeat(11) + "\x1b[201~");
  key("\x1b[200~标记示例 [paste #1]\x1b[201~");
  expect(read()).toContain("标记示例 [paste #1]");
  expect(read()).not.toContain("[Image");
});

it.skipIf(!colorEnabled)(
  "colors only live image elements, including when wrapped or under the cursor",
  async ({ onTestFinished }) => {
    const { ui, key, output, read } = display({ getImage: async () => new Uint8Array([1]), getText: vi.fn() });
    setTheme("dark");
    onTestFinished(() => {
      setTheme("system");
    });
    onTestFinished(ui.close);
    output.state(snapshot);
    key("字面 [Image #1] 附件 ");
    key("\x16");
    await vi.waitFor(() => expect(read()).toContain("附件 [Image #1]"));
    const editor = ui["editor"];
    const dark = theme.getFgAnsi("editorAttachment");
    expect(editor.render(60)[1]).toContain("字面 [Image #1] 附件 " + theme.fg("editorAttachment", "[Image #1]"));
    setTheme("light");
    expect(theme.getFgAnsi("editorAttachment")).not.toBe(dark);
    expect(editor.render(60)[1]).toContain("字面 [Image #1] 附件 " + theme.fg("editorAttachment", "[Image #1]"));
    key("\x1b[D");
    const lines = editor.render(12);
    expect(lines.every((line) => visibleWidth(line) === 12)).toBe(true);
    expect(lines.map(stripTerminalSequences).join("").replace(/\s/g, "")).toContain("附件[Image#1]");
    expect(lines.join("")).toContain(theme.fg("editorAttachment", "["));
    key("\x1b[3~");
    expect(editor.render(60).join("")).not.toContain(theme.getFgAnsi("editorAttachment"));
    expect(read()).toContain("字面 [Image #1]");
  },
);

it("keeps pasted PNG bytes private through edits, blocks early submission, and removes them on exit", async ({
  onTestFinished,
}) => {
  const before = getCapabilities();
  onTestFinished(() => setCapabilities(before));
  setCapabilities({ ...before, images: "kitty" });
  const image = Promise.withResolvers<Uint8Array>();
  const clipboard = { getImage: vi.fn(() => image.promise), getText: vi.fn() };
  const { ui, output, key, read, submit } = display(clipboard);
  onTestFinished(ui.close);
  output.state(snapshot);
  key("说明");
  const editor = ui["editor"];
  const height = editor.render(80).length;
  key("\x16");
  key("\r");
  key("\x1b[13;3u");
  expect(read()).toContain("说明");
  expect(submit).not.toHaveBeenCalled();
  const bytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
  image.resolve(bytes);
  await vi.waitFor(() => expect(read(180)).toContain("[Image #1]"));
  expect(editor.render(80)).toHaveLength(height);
  expect(editor.render(80).join("")).not.toContain("\x1b_G");
  expect(read(180)).not.toContain(".png");
  expect(read(180)).not.toContain("iVBORw0KG");
  expect(clipboard.getText).not.toHaveBeenCalled();
  key("\r");
  expect(submit).toHaveBeenCalledTimes(1);
  const [line, , draft] = submit.mock.calls[0]!;
  expect(line).toBe("说明[Image #1]");
  const file = draftParts(line, snapshot.workspace, draft.images).find((part) => part.type === "file")!;
  expect((await stat(file.path)).mode & 0o777).toBe(0o600);
  expect(await readFile(file.path)).toEqual(bytes);
  ui.close();
  await expect(stat(file.path)).rejects.toMatchObject({ code: "ENOENT" });
});

it("discards clipboard results on a focus change and exposes read failures without losing the draft", async () => {
  const pending = Promise.withResolvers<Uint8Array>();
  const clipboard = { getImage: vi.fn(() => pending.promise), getText: vi.fn() };
  const { ui, output, key, read, submit } = display(clipboard);
  output.state(snapshot);
  key("原来的草稿");
  key("\x16");
  key("\r");
  ui.ask("提问", vi.fn());
  pending.resolve(new Uint8Array([1, 2, 3]));
  await setImmediate();
  expect(read()).not.toContain("[Image");
  key("\x1b");
  expect(read()).toContain("原来的草稿");
  expect(read()).not.toContain("正在粘贴");
  expect(read()).not.toContain("[Image");
  clipboard.getImage.mockRejectedValueOnce(new Error("读取失败"));
  key("\x16");
  await vi.waitFor(() => expect(read()).toContain("读取失败"));
  expect(read()).toContain("原来的草稿");
  expect(submit).not.toHaveBeenCalled();
});

it("displays image labels in mixed history and supplements without exposing private paths", () => {
  const { output, read } = display();
  const file = {
    type: "file" as const,
    filename: "截图-12.png",
    mediaType: "image/png",
    url: "file:///private/image.png",
  };
  const parts = [{ type: "text" as const, text: "请比较" }, file, { type: "text" as const, text: "和" }, file];
  output.attach({
    sessionSnapshot: {
      ...snapshot,
      messages: [
        { id: "first", role: "user", parts },
        { id: "second", role: "assistant", parts: [{ type: "steering-message", id: "third", parts: [file] }] },
      ],
    },
    segment: null,
  });
  expect(read()).toContain("请比较[Image #1]和[Image #2]");
  expect(read()).toMatch(/\[Steering\]\s+\[Image #1\]/);
  expect(read()).not.toContain(".png");
});

it.each([
  ["/sett", "/settings", true],
  ["/thinking hi", "/thinking high", false],
] as const)("confirms the selected completion for %s before Alt+Enter submits", async (prefix, completed, submits) => {
  const { ui, output, key, submit } = display();
  output.state({ ...snapshot, status: "running", turnId: "turn" });
  for (const char of prefix) key(char);
  await vi.waitFor(() => expect(ui["editor"].isShowingAutocomplete()).toBe(true));
  key("\x1b[13;3u");
  expect(ui["editor"].isShowingAutocomplete()).toBe(false);
  if (!submits) {
    expect(submit).not.toHaveBeenCalled();
    expect(ui["editor"].getText().trim()).toBe(completed);
    key("\x1b[13;3u");
  }
  expect(submit).toHaveBeenCalledExactlyOnceWith(completed);
});

it("queues Alt+Enter only for a live turn and previews the two delivery modes separately", () => {
  const { output, submit, key, read } = display();
  output.state(snapshot);
  key("first");
  key("\x1b[13;3u");
  expect(submit).toHaveBeenCalledExactlyOnceWith("first");
  output.state({ ...snapshot, status: "running", turnId: "turn" });
  key("second");
  key("\x1b[13;3u");
  expect(submit.mock.calls[1]).toEqual(["second", "next-turn"]);
  expect(read()).not.toContain("second");
  output.state({
    ...snapshot,
    status: "running",
    turnId: "turn",
    pendingInputs: [
      { id: "a", turnId: "turn", mode: "follow-up", state: "accepted", text: "correction" },
      { id: "b", turnId: "turn", mode: "next-turn", state: "accepted", text: "second" },
    ],
  });
  expect(read()).toContain("Steering: correction");
  expect(read()).toContain("Follow-up: second");
});
it("replaces the pending preview with one delivered supplement and preserves its position on resume", () => {
  const { output, read } = display();
  const parts = [
    { type: "text" as const, text: "看看这份清单" },
    { type: "file" as const, mediaType: "text/plain", filename: "出行 清单.md", url: "file:///notes" },
  ];
  const delivered = { type: "steering-message" as const, id: "second", parts };
  output.start("segment");
  output.state({
    ...snapshot,
    status: "running",
    turnId: "turn",
    pendingInputs: [{ id: delivered.id, turnId: "turn", mode: "follow-up", state: "accepted", text: "看看这份清单" }],
  });
  expect(read()).toContain("看看这份清单");
  output.receive({ type: "stream", sessionId: snapshot.id, segmentId: "segment", index: 0, chunk: delivered });
  expect(read()).not.toContain("待投递");
  expect(read().split("看看这份清单")).toHaveLength(2);
  expect(read()).toContain("出行 清单.md");
  const resumed = display();
  resumed.output.attach({
    sessionSnapshot: {
      ...snapshot,
      messages: [
        {
          id: "turn",
          role: "assistant",
          parts: [{ type: "text", text: "出发前" }, delivered, { type: "text", text: " 新的安排" }],
        },
      ],
    },
    segment: null,
  });
  expect(resumed.read()).toMatch(/出发前[\s\S]*看看这份清单.*出行 清单.md[\s\S]*新的安排/);
  expect(resumed.read().match(/出发前|新的安排/g)).toHaveLength(2);
});

it("pages by the selector window, filters names with IDs and maps a result to its original provider", () => {
  const { ui, key, read } = display();
  const choose = vi.fn();
  ui.selectModel(
    Array.from({ length: 15 }, (_, i) => ({
      model: "模型 " + (i + 1),
      id: "ark-" + (i + 1),
      is_default: false,
      is_enabled: true,
      provider_kind: "chat",
      context_window_k: 500,
    })),
    "ark-1",
    choose,
  );
  expect(read()).toContain("✓ 模型 1");
  key("\x1b[6~");
  expect(read()).toContain("11/15");
  key("ark 模型 12");
  expect(read()).toContain("ark-12");
  expect(read()).not.toContain("ark-11");
  key("\r");
  expect(choose).toHaveBeenCalledExactlyOnceWith("ark-12");
});

it("protects a draft from Ctrl+D, clears on Ctrl+C and exits only on a second press", () => {
  const { output, quit, key, read } = display();
  output.state(snapshot);
  key("hello");
  key("\x01");
  key("\x04");
  expect(read()).toContain("ello");
  expect(quit).not.toHaveBeenCalled();
  key("\x03");
  expect(read()).not.toContain("ello");
  expect(read().split("\n").at(-1)).toContain("Press Ctrl+C again to exit");
  expect(quit).not.toHaveBeenCalled();
  key("\x03");
  expect(quit).toHaveBeenCalledTimes(1);
  expect(read()).not.toContain("Press Ctrl+C again");
});

it("uses the configured clear shortcut and ignores key repeats when confirming exit", () => {
  const { ui, output, quit, key, read } = display();
  ui["keybindings"].setUserBindings({ "app.clear": "ctrl+e" });
  output.state(snapshot);
  key("\x05");
  expect(read()).toContain("Press Ctrl+E again to exit");
  key("\x1b[101;5:2u");
  expect(quit).not.toHaveBeenCalled();
  key("\x05");
  expect(quit).toHaveBeenCalledOnce();
});

it("expires the exit hint with the shortcut and disarms it on input, focus change or close", () => {
  const { ui, output, quit, key, read } = display();
  output.state(snapshot);
  vi.useFakeTimers();
  try {
    const normal = read();
    key("\x03");
    expect(read(16)).toContain("Ctrl+C to exit");
    vi.advanceTimersByTime(999);
    expect(read()).toContain("Press Ctrl+C again to exit");
    vi.advanceTimersByTime(1);
    expect(read()).toBe(normal);
    key("\x03");
    key("继续");
    expect(read()).not.toContain("Press Ctrl+C again");
    key("\x03");
    expect(read()).toContain("Press Ctrl+C again to exit");
    ui.command("/settings");
    expect(read()).not.toContain("Press Ctrl+C again");
    key("\x1b");
    key("\x03");
    expect(quit).not.toHaveBeenCalled();
    expect(read()).toContain("Press Ctrl+C again to exit");
    ui.close();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("clears the draft before offering task actions and never exits a running turn on double Ctrl+C", () => {
  const { ui, output, submit, quit, key, read } = display();
  const choose = vi.fn();
  ui.onRunningTask = choose;
  output.state({ ...snapshot, status: "running", turnId: "first" });
  key("草稿");
  key("\x03");
  expect(read()).not.toContain("草稿");
  expect(read()).toContain("Press Ctrl+C again for task options");
  key("\x03");
  expect(read()).toContain("Task is still running");
  expect(read()).toContain("→ 1. Cancel task");
  expect(read()).toContain("2. Run in background");
  expect(read()).toContain("3. Cancel and exit");
  key("\x1b");
  expect(ui.busy).toBe(false);
  key("\x03");
  key("\x03");
  expect(quit).not.toHaveBeenCalled();
  expect(choose).not.toHaveBeenCalled();
  expect(submit).not.toHaveBeenCalled();
  expect(ui.busy).toBe(false);
  key("\x03");
  output.state({ ...snapshot, status: "running", turnId: "next" });
  expect(ui.busy).toBe(false);
  key("\x03");
  output.state({ ...snapshot, status: "waiting", turnId: "next" });
  expect(ui.busy).toBe(false);
  expect(choose).not.toHaveBeenCalled();
});

it.each([
  ["cancel", ["\r"]],
  ["background", ["\x1b[B", "\r"]],
  ["exit", ["3"]],
] as const)("binds the %s action to the displayed turn without quitting prematurely", (action, keys) => {
  const { ui, output, quit, key, read } = display();
  const choose = vi.fn();
  ui.onRunningTask = choose;
  output.state({ ...snapshot, status: "running", turnId: "turn" });
  key("\x03");
  expect(read(37)).toContain("Task is still running");
  for (const data of keys) key(data);
  expect(choose).toHaveBeenCalledExactlyOnceWith(action, "turn");
  expect(quit).not.toHaveBeenCalled();
});

it("uses host usage and copies only assistant source, even when public reasoning is visible", async () => {
  const setText = vi.fn();
  const { ui, output, key, read } = display({ getImage: async () => null, getText: async () => null, setText });
  output.attach({
    sessionSnapshot: {
      ...snapshot,
      contextUsage: {
        usedTokens: 13405,
        contextWindow: 512000,
        autoCompactAt: 460800,
        estimated: true,
        compacted: false,
        categories: [{ id: "tools", tokens: 10 }],
      },
    },
    segment: {
      id: "reply",
      nextIndex: 3,
      chunks: [
        { type: "reasoning-delta", id: "r", delta: "公开思考" },
        { type: "text-delta", id: "t", delta: "**答案**" },
        { type: "text-end", id: "t" },
      ],
    },
  });
  expect(read()).toContain("公开思考");
  key("\x14");
  expect(read()).not.toContain("公开思考");
  key("\x18");
  await setImmediate();
  expect(setText).toHaveBeenCalledExactlyOnceWith("**答案**");
  expect(read()).toContain("Context 512k used 2.6%");
  expect(read()).not.toContain("460800");
  ui.command("/session");
  expect(read()).toContain("Session Info");
  expect(read()).toContain("Permissions: Request approval");
  expect(read()).toContain("~2.6% used  13405 / 512000 tokens");
  expect(read()).toContain("Compaction threshold  460800 tokens");
  expect(read()).toContain("Tool definitions  10");
});

it("times Working from the host start across steps, waits and replay, then uses only the recorded duration", () => {
  const { output, ui, read } = display();
  vi.spyOn(ui["renderer"], "stop").mockImplementation(() => {});
  vi.spyOn(ui["renderer"].terminal, "setProgramStatus").mockImplementation(() => {});
  ui["isInitialized"] = true;
  vi.useFakeTimers();
  try {
    const startedAt = new Date(Date.now() - 107_000).toISOString();
    const running = { ...snapshot, status: "running" as const, turnId: "turn" };
    const start: SessionChunk = {
      type: "start",
      messageId: "turn",
      messageMetadata: { startedAt, status: "streaming" },
    };
    const event = { type: "stream" as const, sessionId: snapshot.id, segmentId: "live" };
    output.attach({ sessionSnapshot: running, segment: { id: "live", nextIndex: 0, chunks: [] } });
    expect(read()).not.toMatch(/Working \(\d/);
    output.receive({ ...event, index: 0, chunk: start });
    expect(read()).toContain("Working (1m 47s • esc to interrupt)");
    expect(read(24)).toContain("Working (1m 47s)");
    vi.advanceTimersByTime(1000);
    expect(read()).toContain("Working (1m 48s");
    output.receive({ ...event, index: 1, chunk: { type: "start-step" } });
    output.state({ ...running, status: "waiting" });
    expect(read()).not.toContain("Working");
    vi.advanceTimersByTime(2000);
    output.state(running);
    expect(read()).toContain("Working (1m 50s");
    output.attach({ sessionSnapshot: running, segment: { id: "resumed", nextIndex: 9, chunks: [start] } });
    expect(read()).toContain("Working (1m 50s");
    ui.onChunk({ type: "text-delta", id: "reply", delta: "普通回复" });
    ui.onChunk({ type: "finish", messageMetadata: { durationMs: 84_000, status: "completed" } });
    expect(read()).not.toContain("1m 50s");
    output.state(snapshot);
    vi.advanceTimersByTime(3000);
    expect(read().match(/Took 1m 24s/g)).toHaveLength(1);
    expect(read()).not.toMatch(/Working|Steps/);
    expect(vi.getTimerCount()).toBe(0);
    output.attach({ sessionSnapshot: running, segment: { id: "other", nextIndex: 0, chunks: [] } });
    ui.onChunk({ type: "start", messageMetadata: { startedAt: "not a date" } });
    expect(read()).toContain("Working (esc to interrupt)");
  } finally {
    ui.leaveSession();
    const timers = vi.getTimerCount();
    vi.useRealTimers();
    expect(timers).toBe(0);
  }
});

it("shows recorded time without a disclosure for plain replies and never infers a missing duration", () => {
  const { read, output } = display();
  const reply = { role: "assistant" as const, parts: [{ type: "text" as const, text: "答复" }] };
  output.attach({
    sessionSnapshot: {
      ...snapshot,
      messages: [
        { ...reply, id: "one", metadata: { status: "completed", durationMs: 7_000 } },
        { ...reply, id: "two", metadata: { status: "completed", startedAt: "2026-01-01T00:00:00Z" } },
      ],
    },
    segment: null,
  });
  expect(read().match(/Took .*$/gm)).toEqual(["Took 7s"]);
  expect(read()).not.toContain("Steps");
});

it("shows the host duration for cancelled and failed turns and stops unfinished tools", () => {
  for (const status of ["cancelled", "failed"] as const) {
    const { read, output } = display();
    output.attach({
      sessionSnapshot: snapshot,
      segment: {
        id: "one",
        nextIndex: 2,
        chunks: [
          { type: "tool-input-start", toolName: "bash", toolCallId: "shell" },
          { type: "finish", messageMetadata: { status, durationMs: 65000 } },
        ],
      },
    });
    expect(read()).toContain("Took 1m 5s");
    expect(read()).toContain(status === "failed" ? "Failed" : "Cancelled");
    expect(read()).not.toContain("Steps");
  }
});
it("restores compaction progress after a retry and clears transient indicators on segment and session changes", () => {
  const { output, ui, read } = display();
  vi.spyOn(ui["renderer"], "stop").mockImplementation(() => {});
  vi.spyOn(ui["renderer"].terminal, "setProgramStatus").mockImplementation(() => {});
  ui["isInitialized"] = true;
  const retry = (state: "retrying" | "recovered" | "failed") =>
    ui.onChunk({
      type: "data-model-retry",
      transient: true,
      data: { state, reason: "timeout", attempt: 2, maxAttempts: 5 },
    });
  const compact = (state: "started" | "completed") =>
    ui.onChunk({
      type: "data-context-compaction",
      transient: true,
      data: { state, phase: "step" },
    });
  try {
    output.attach({
      sessionSnapshot: { ...snapshot, status: "running" },
      segment: { id: "seg", chunks: [], nextIndex: 0 },
    });
    ui.onChunk({ type: "start", messageMetadata: { startedAt: new Date(Date.now() - 75_000).toISOString() } });
    compact("started");
    expect(read()).toContain("Compacting context...");
    retry("retrying");
    expect(read()).toContain("Retrying (2/5)");
    expect(read()).toContain("Compacting context");
    expect(read()).not.toContain("Working");
    retry("recovered");
    expect(read()).toContain("Compacting context...");
    compact("completed");
    expect(read()).toContain("Working (1m ");
    retry("retrying");
    retry("failed");
    expect(read()).not.toContain("Retrying");
    compact("started");
    output.start("next");
    expect(read()).toContain("Working (esc to interrupt)");
    retry("retrying");
    ui.update({ ...snapshot, status: "waiting" });
    expect(read()).not.toContain("Retrying");
    ui.update({ ...snapshot, status: "running" });
    expect(read()).toContain("Working");
  } finally {
    ui.leaveSession();
  }
  expect(ui["activeStatusIndicator"]).toBeUndefined();
});
it("animates the title on attach without a new event, follows renames and clears it on leave", () => {
  const { ui, output } = display();
  const renderer = ui["renderer"];
  const title = vi.mocked(renderer.terminal.setTitle);
  const status = vi.spyOn(renderer.terminal, "setProgramStatus").mockImplementation(() => {});
  const progress = vi.spyOn(renderer.terminal, "setProgress").mockImplementation(() => {});
  vi.spyOn(renderer, "stop").mockImplementation(() => {});
  ui["isInitialized"] = true;
  vi.useFakeTimers();
  try {
    output.state(snapshot);
    expect(title).toHaveBeenLastCalledWith("comer | 旅行计划");
    const running = { ...snapshot, title: "审查\nCLI", status: "running" as const, turnId: "turn" };
    output.attach({ sessionSnapshot: running, segment: { id: "live", nextIndex: 0, chunks: [] } });
    expect(title).toHaveBeenLastCalledWith("⠋ 审查 CLI | 旅行计划");
    output.state(running);
    expect(title).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(100);
    expect(title).toHaveBeenLastCalledWith("⠙ 审查 CLI | 旅行计划");
    output.state({ ...running, title: "新\x1b]0;bad\x07\u202e标题" });
    expect(title).toHaveBeenLastCalledWith("⠙ 新标题 | 旅行计划");
    expect(status).toHaveBeenCalledTimes(2);
    expect(progress).not.toHaveBeenCalled();
    output.state({ ...running, status: "waiting" });
    expect(title).toHaveBeenLastCalledWith("[!] Needs input 审查 CLI | 旅行计划");
    expect(vi.getTimerCount()).toBe(0);
    output.state(running);
    output.state({ ...running, status: "idle", turnId: null });
    expect(title).toHaveBeenLastCalledWith("审查 CLI | 旅行计划");
    expect(vi.getTimerCount()).toBe(0);
    output.state(running);
    ui.leaveSession();
    expect(title).toHaveBeenLastCalledWith("");
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    ui.leaveSession();
    vi.useRealTimers();
  }
});

it("reports state transitions without user content and stops the spinner and progress on exit", () => {
  const { ui, read, key } = display();
  const terminal = ui["renderer"].terminal;
  ui.command("/settings");
  key("terminal progress");
  key("\r");
  key("\x1b");
  const progress = vi.spyOn(terminal, "setProgress").mockImplementation(() => {});
  const status = vi.spyOn(terminal, "setProgramStatus").mockImplementation(() => {});
  vi.spyOn(ui["renderer"], "stop").mockImplementation(() => {});
  ui["isInitialized"] = true;
  try {
    ui.update({ ...snapshot, status: "running" });
    ui.update({ ...snapshot, status: "running" });
    expect(read(36)).toMatch(/── .*Working/);
    ui.update({ ...snapshot, status: "waiting" });
    expect(read(36)).not.toContain("Working");
    expect(read(36)).toContain("Needs input");
    ui.update({ ...snapshot, status: "running" });
  } finally {
    ui["snapshot"] = undefined;
    ui.close();
  }
  expect(progress.mock.calls.flat()).toEqual([true, false, true, false]);
  expect(status.mock.calls.map(([x]) => x)).toEqual(
    ["working", "blocked", "working", "clear"].map((state) => ({ app: "comer", state })),
  );
});

it("folds the completed turn once across steps and keeps the result and its files on screen", () => {
  const { ui, output, read, key } = display();
  const metadata = { status: "completed", durationMs: 65_000 };
  const file = {
    type: "data-file" as const,
    id: "a".repeat(32),
    data: {
      file_id: "a".repeat(32),
      filename: "路线.md",
      workspace_path: "旅行/路线.md",
      title: "路线",
      media_type: "text/markdown",
      updated: false,
      etag: '"' + "a".repeat(32) + '"',
    },
  };
  const shot = {
    ...file,
    id: "b".repeat(32),
    data: {
      ...file.data,
      file_id: "b".repeat(32),
      filename: "view.png",
      title: "view",
      workspace_path: "screenshots/view.png",
      media_type: "image/png",
    },
  };
  const user = { id: "question", role: "user" as const, parts: [{ type: "text" as const, text: "整理出行清单" }] };
  const command = { toolName: "bash", toolCallId: "a", input: { command: "pwd" } };
  const result = { ok: true, status: "completed", data: { exit_code: 0, output: "当前目录" } };
  const chunks = [
    { type: "text-delta" as const, id: "intro", delta: "先查看目录" },
    { type: "text-end" as const, id: "intro" },
    { type: "tool-input-available" as const, ...command },
    { type: "tool-output-available" as const, toolCallId: "a", output: result },
    file,
    shot,
    { ...file, id: "c".repeat(32), data: { ...file.data, file_id: "c".repeat(32), workspace_path: "draft.md" } },
    { type: "start-step" as const },
    {
      ...file,
      id: "c".repeat(32),
      data: { ...file.data, file_id: "c".repeat(32), workspace_path: "draft.md", deleted: true },
    },
    { type: "text-delta" as const, id: "notes", delta: "下一步生成清单" },
    { type: "text-end" as const, id: "notes" },
    { type: "start-step" as const },
    { type: "text-delta" as const, id: "reply", delta: "清单已完成" },
    { type: "text-end" as const, id: "reply" },
  ];
  output.attach({
    sessionSnapshot: { ...snapshot, messages: [user] },
    segment: { id: "live", nextIndex: chunks.length, chunks },
  });
  expect(read()).toContain("先查看目录");
  expect(read()).not.toContain("screenshots/view.png");
  expect(read()).toContain("pwd");
  expect(read()).not.toContain("Steps");
  output.receive({
    type: "stream",
    sessionId: snapshot.id,
    segmentId: "live",
    index: chunks.length,
    chunk: { type: "finish", messageMetadata: metadata },
  });
  const folded = read();
  expect(folded.match(/Steps/g)).toHaveLength(1);
  expect(folded).toContain("Took 1m 5s");
  expect(folded).toContain("Ctrl+O");
  expect(folded).toContain("整理出行清单");
  expect(folded).toContain("清单已完成");
  expect(folded).toContain("路线.md");
  expect(folded).not.toMatch(/查看目录|pwd|下一步/);
  expect(folded).toContain("screenshots/view.png");
  expect(folded).not.toContain("draft.md");
  expect(ui.chatContainer.lastReply).toBe("清单已完成");
  key("\x0f");
  expect(read()).toContain("pwd");
  expect(read()).toContain("先查看目录");
  expect(read()).toContain("下一步生成清单");
  expect(read().match(/路线.md/g)).toHaveLength(1);
  key("\x0f");
  expect(read(24)).not.toContain("pwd");
  expect(read().replace(/\n\n Tool output: collapsed/, "")).toBe(folded);

  const replay = display();
  replay.output.attach({
    sessionSnapshot: {
      ...snapshot,
      messages: [
        user,
        {
          id: "reply",
          role: "assistant",
          metadata,
          parts: [
            { type: "text", text: "先查看目录" },
            { type: "dynamic-tool", ...command, state: "output-available", output: result },
            file,
            shot,
            { type: "step-start" },
            { type: "text", text: "下一步生成清单" },
            { type: "step-start" },
            { type: "text", text: "清单已完成" },
          ],
        },
      ],
    },
    segment: null,
  });
  expect(replay.read()).toBe(folded);
  expect(replay.ui.chatContainer.lastReply).toBe(ui.chatContainer.lastReply);
  replay.key("\x0f");
  expect(replay.read()).toContain("pwd");
});

it("discovers local themes, repaints on reload and keeps the previous draft when a theme disappears", async () => {
  const home = await mkdtemp(join(tmpdir(), "comer-themes-"));
  vi.stubEnv("COMER_HOME", home);
  try {
    await mkdir(join(home, "themes"));
    const { ui, output, key, read } = display();
    output.state(snapshot);
    key("保留");
    const source = JSON.parse(
      await readFile(new URL("../src/modes/interactive/theme/dark.json", import.meta.url), "utf8"),
    );
    source.name = "zen";
    const path = join(home, "themes", "theme-file.json");
    await writeFile(path, "\uFEFF" + JSON.stringify(source));
    await writeFile(join(home, "themes", "invalid.json"), JSON.stringify({ name: "broken", colors: {} }));
    ui.command("/reload");
    ui.command("/settings");
    key("theme");
    key("\r");
    expect(read()).toContain("zen");
    expect(read()).not.toContain("broken");
    for (let i = 0; i < 4; i++) key("\x1b[B");
    expect(theme.name).toBe("zen");
    key("\r");
    key("\x1b");
    expect(theme.name).toBe("zen");
    await rm(path);
    ui.command("/reload");
    expect(theme.name).toBe("system");
    expect(ui["settings"].currentTheme).toBe("system");
    expect(read()).toContain("> 保留");
  } finally {
    vi.unstubAllEnvs();
    setTheme("system");
    await rm(home, { recursive: true, force: true });
  }
});

it("previews the selected theme on existing turns, cancels a preview, and filters reasoning levels", async () => {
  const { ui, output, key, read } = display();
  output.state(snapshot);
  const original = theme.name;
  try {
    setTheme("system");
    ui.chatContainer.user("保留这份草稿");
    key("草稿");
    ui.command("/settings");
    expect(read()).toContain(getCapabilities().images ? "→ Show images" : "→ Show hardware cursor");
    key("theme");
    key("\r");
    key("\x1b[B");
    expect(read()).toContain("automatic");
    key("\x1b[B");
    expect(theme.name).toBe("dark");
    const dark = ui.chatContainer.render(72).join("");
    key("\x1b[B");
    expect(theme.name).toBe("light");
    expect(ui.chatContainer.render(72).join("") === dark).toBe(!colorEnabled);
    key("\x1b");
    expect(theme.name).toBe("system");
    key("\x1b");
    expect(read()).toContain("草稿");
    ui.command("/settings");
    key("theme");
    key("\r");
    key("\x1b[B");
    key("\x1b[B");
    key("\r");
    key("\x1b");
    expect(theme.name).toBe("dark");
    const apply = vi.fn();
    await settings("/thinking", snapshot, ui, async () => [], apply);
    expect(read()).toContain("Moderate reasoning");
    expect(read()).toContain("Enter to select");
    key("maximum");
    expect(read()).toContain("max");
    key("\r");
    expect(apply).toHaveBeenCalledExactlyOnceWith({
      type: "model",
      providerId: snapshot.providerId,
      reasoningEffort: "max",
    });
  } finally {
    setTheme(original);
  }
});

it("renders streamed arguments only until canonical input, retaining sources and images on a folded turn", async () => {
  const { output, read, key } = display();
  const chunks: SessionChunk[] = [
    { type: "tool-input-start", toolName: "read_file", toolCallId: "read" },
    { type: "tool-input-delta", toolCallId: "read", inputTextDelta: '{"path":"scratch' },
  ];
  output.attach({ sessionSnapshot: snapshot, segment: { id: "one", chunks, nextIndex: 2 } });
  await vi.waitFor(() => expect(read()).toContain("scratch"));
  const event = { type: "stream" as const, segmentId: "one", sessionId: snapshot.id };
  let index = 2;
  const push = (chunk: SessionChunk) => output.receive({ ...event, index: index++, chunk });
  push({ type: "tool-input-available", toolName: "read_file", toolCallId: "read", input: { path: "index.ts" } });
  expect(read()).not.toContain("scratch");
  push({
    type: "tool-output-available",
    toolCallId: "read",
    output: { ok: true, status: "completed", data: { content: "const oldValue = 2" } },
  });
  const url = { type: "source-url" as const, sourceId: "link", url: "https://example.org", title: "资料" };
  const doc = {
    type: "source-document" as const,
    sourceId: "doc",
    title: "手册",
    filename: "guide.pdf",
    mediaType: "application/pdf",
  };
  const png = {
    type: "file" as const,
    mediaType: "image/png",
    url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  };
  push(url);
  push(doc);
  push(png);
  push({ type: "start-step" });
  push({ type: "text-delta", id: "last", delta: "说明在这里" });
  const metadata = { status: "completed", durationMs: 2000 };
  push({ type: "finish", messageMetadata: metadata });
  const result = read();
  expect(result).toContain("说明在这里");
  expect(result).toContain("资料 · https://example.org");
  expect(result).toContain("手册 · guide.pdf");
  expect(result).toContain("[Image #1]");
  expect(result).not.toContain("base64");
  expect(result).not.toContain("oldValue");
  const replay = display();
  replay.output.attach({
    sessionSnapshot: {
      ...snapshot,
      messages: [
        {
          id: "m",
          role: "assistant",
          metadata,
          parts: [
            {
              type: "dynamic-tool",
              toolName: "read_file",
              toolCallId: "read",
              state: "output-available",
              input: { path: "index.ts" },
              output: { ok: true, status: "completed", data: { content: "const oldValue = 2" } },
            },
            url,
            doc,
            png,
            { type: "step-start" },
            { type: "text", text: "说明在这里" },
          ],
        },
      ],
    },
    segment: null,
  });
  expect(replay.read()).toBe(result);
  key("\x0f");
  expect(read().match(/oldValue/g)).toHaveLength(1);
});

it("rolls back only the superseded step and its copy target, retaining previous tool output", () => {
  const { ui, output, read } = display();
  const chunks: SessionChunk[] = [
    { type: "start-step" },
    { type: "tool-input-available", toolName: "bash", toolCallId: "first", input: { command: "pwd" } },
    {
      type: "tool-output-available",
      toolCallId: "first",
      output: { status: "completed", data: { exit_code: 0, output: "retained" } },
    },
    { type: "text-delta", id: "result", delta: "之前的答复" },
    { type: "text-end", id: "result" },
    { type: "start-step" },
    { type: "text-delta", id: "retry", delta: "过时的答复" },
    { type: "tool-input-start", toolName: "discarded", toolCallId: "second" },
    { type: "reset-step" },
  ];
  output.attach({ sessionSnapshot: snapshot, segment: { id: "two", chunks, nextIndex: 44 } });
  expect(read()).toContain("retained");
  expect(read()).not.toMatch(/过时|discarded/);
  expect(ui.chatContainer.lastReply).toBe("之前的答复");
  const event = { type: "stream" as const, segmentId: "two", sessionId: snapshot.id };
  const chunk = { type: "text-delta" as const, id: "retry", delta: "当前答复" };
  output.receive({ ...event, index: 44, chunk });
  output.receive({ ...event, index: 44, chunk });
  expect(read().match(/当前答复/g)).toHaveLength(1);
  expect(ui.chatContainer.lastReply).toBe("当前答复");
  expect(() => output.receive({ ...event, index: 46, chunk })).toThrow("Missing session events");
});

it.each(["cancelled", "failed"])(
  "settles outstanding tool cards and leaves the partial answer visible on %s",
  (status) => {
    const { output, read } = display();
    const chunks: SessionChunk[] = [
      { type: "tool-input-start", toolName: "bash", toolCallId: "pending" },
      { type: "text-delta", id: "text", delta: "保留部分结果" },
      { type: "finish", messageMetadata: { status, durationMs: 4000 } },
    ];
    output.attach({ sessionSnapshot: snapshot, segment: { id: "last", chunks, nextIndex: chunks.length } });
    expect(read()).toContain("保留部分结果");
    expect(read()).toContain("Took 4s");
    expect(read()).not.toMatch(/Working|Steps/);
  },
);

it("replaces the current projection on reattach and discards the previous branch without losing the draft", () => {
  const { output, read, key, ui } = display();
  const question = { role: "user" as const, id: "question", parts: [{ type: "text" as const, text: "原始问题" }] };
  const current = { ...snapshot, messages: [question] };
  const chunk = { type: "text-delta" as const, id: "m", delta: "部分回答" };
  output.attach({ sessionSnapshot: current, segment: { id: "s", chunks: [chunk], nextIndex: 8 } });
  key("新的草稿");
  output.attach({
    sessionSnapshot: current,
    segment: { id: "s", chunks: [{ ...chunk, delta: "部分回答已更新" }], nextIndex: 10 },
  });
  expect(read().match(/部分回答/g)).toHaveLength(1);
  output.receive({
    type: "stream",
    sessionId: snapshot.id,
    segmentId: "s",
    index: 10,
    chunk: { ...chunk, delta: "结束" },
  });
  expect(read()).toContain("部分回答已更新结束");
  output.attach({
    sessionSnapshot: {
      ...snapshot,
      messages: [{ ...question, id: "other", parts: [{ type: "text", text: "切换分支" }] }],
    },
    segment: null,
  });
  expect(read()).not.toMatch(/原始问题|部分回答/);
  expect(read()).toContain("切换分支");
  expect(read()).toContain("新的草稿");
  expect(ui.chatContainer.lastReply).toBe("");
});

it("updates settings on existing rows without losing the draft or toggling a folded turn", () => {
  const { ui, output, key, read } = display();
  output.state(snapshot);
  const chat = ui.chatContainer;
  chat.user("Sent prompt");
  chat.thinking("private preview");
  chat.assistant("Answer");
  chat.complete({ status: "completed", durationMs: 1340 });
  key("draft");
  const adjust = (query: string) => {
    ui.command("/settings");
    key(query);
    expect(read().toLowerCase()).toContain(query);
    key("\r");
    key("\x1b");
  };
  adjust("output padding");
  expect(stripTerminalSequences(chat.render(80).join("\n"))).toMatch(/^Answer/m);
  adjust("editor padding");
  expect(ui["editor"].getPaddingX()).toBe(1);
  adjust("hide thinking");
  expect(chat.showThinking).toBe(false);
  expect(read()).toContain("Steps");
  expect(read()).not.toContain("private preview");
  key("\x0f");
  expect(read()).toContain("Thinking...");
  key("\x14");
  expect(read()).toContain("private preview");
  expect(read()).toContain("draft");
  expect(ui["editor"].getText()).toBe("draft");
});

it("keeps a session model scope for cycling, allows Tab to select from all models and refreshes unavailable IDs", async () => {
  const { ui, read, key } = display();
  const items = ["a", "b", "c"].map((id) => ({
    id,
    model: "Model " + id,
    is_enabled: true,
    provider_kind: "chat",
    context_window_k: 500,
    is_default: id === "a",
  }));
  ui.showModelsSelector(items);
  expect(read()).toContain("Model Configuration");
  key("\x1b[B");
  key("\r");
  key("\x1b");
  expect(ui.getScopedModels(items).map((item) => item.id)).toEqual(["a", "c"]);
  expect(cycleSetting("next", { ...snapshot, providerId: "a" }, ui)).toEqual({
    providerId: "c",
    reasoningEffort: "medium",
  });
  const select = vi.fn();
  ui.selectModel(items, "a", select);
  expect(read()).toContain("all/scoped");
  expect(read()).not.toContain("Model b");
  key("\t");
  expect(read()).toContain("Model b");
  key("\x1b[B");
  key("\r");
  expect(select).toHaveBeenCalledExactlyOnceWith("b");
  expect(ui.getScopedModels(items.slice(1))).toEqual([items[2]]);
});

it("navigates selected and alternate answers using host leaf IDs, with no side effects on cancel or copy", async () => {
  const setText = vi.fn();
  const { ui, key, read, submit, output } = display({ setText, getText: async () => null, getImage: async () => null });
  output.state(snapshot);
  const tree = sessionTree({
    messages: [
      { role: "user", id: "p1", parts: [{ type: "text", text: "First prompt" }] },
      { role: "assistant", id: "a1", parts: [{ type: "text", text: "First reply" }] },
      { role: "user", id: "p2", parts: [{ type: "text", text: "Second prompt" }] },
      { role: "assistant", id: "a2", parts: [{ type: "text", text: "Second reply" }] },
    ],
    branches: [
      {
        parent_message_id: "p2",
        selected_message_id: "a2",
        candidates: [
          { role: "assistant", message_id: "a2", leaf_message_id: "a2", created_at: "now" },
          { role: "assistant", message_id: "alternative", leaf_message_id: "alt-leaf", created_at: "earlier" },
        ],
      },
    ],
  });
  key("\x1b");
  key("\x1b");
  expect(submit).toHaveBeenCalledExactlyOnceWith("/tree");
  const navigate = vi.fn();
  ui.showTreeSelector(tree, navigate);
  expect(read(49)).toContain("Session Tree");
  key("\x18");
  await setImmediate();
  expect(setText).toHaveBeenCalledExactlyOnceWith("Second reply");
  key("\x15");
  expect(read()).toContain("First prompt");
  expect(read()).not.toContain("First reply");
  key("\x1b");
  expect(navigate).not.toHaveBeenCalled();
  ui.showTreeSelector(tree, navigate);
  key("alternative");
  key("\r");
  expect(navigate).toHaveBeenCalledExactlyOnceWith({
    type: "select",
    expectedLeaf: "a2",
    target: "alt-leaf",
    draft: undefined,
  });
  navigate.mockClear();
  ui.showUserMessageSelector(tree, navigate);
  expect(read()).toContain("Fork from Message");
  key("\r");
  expect(navigate).toHaveBeenCalledExactlyOnceWith({ type: "fork", target: "a1", draft: "Second prompt" });
  navigate.mockClear();
  ui.showUserMessageSelector(tree, navigate);
  key("\x1b[A");
  key("\r");
  expect(navigate).toHaveBeenCalledExactlyOnceWith({ type: "new", draft: "First prompt" });
});

it("uses the same workspace for completions and attachment resolution after resume", async () => {
  const { ui, output } = display();
  output.state(snapshot);
  const provider = ui["createBaseAutocompleteProvider"]();
  const options = { signal: new AbortController().signal };
  const hints = await provider.getSuggestions(["/thinking hi"], 0, 12, options);
  expect(hints?.items[0]?.value).toBe("high");
  const completed = provider.applyCompletion(
    ["review @fi"],
    0,
    10,
    { label: "file name.ts", value: '@"file name.ts"' },
    "@fi",
  );
  const text = completed.lines[0]!.trim();
  expect(text).toBe('review @"./file name.ts"');
  for (const cwd of [snapshot.workspace, "/tmp/another project"]) {
    expect(draftParts(text, cwd)).toEqual([
      { type: "text", text: "review " },
      { type: "file", path: join(cwd, "file name.ts") },
    ]);
  }
  const absolute = provider.applyCompletion(["@/tm"], 0, 4, { label: "file", value: "@/tmp/file" }, "@/tm");
  expect(absolute.lines[0]).toBe("@/tmp/file ");
});

it("keeps the quota warning after partial output and restores notice-only history", () => {
  const { output, read } = display();
  const notice = { level: "warning", code: "quota", message: "额度不足，请缩短上下文" };
  output.attach({
    sessionSnapshot: snapshot,
    segment: {
      id: "seg",
      nextIndex: 2,
      chunks: [
        { type: "text-delta", id: "t", delta: "部分结果" },
        { type: "finish", finishReason: "other", messageMetadata: { status: "failed", notice } },
      ],
    },
  });
  expect(read()).toMatch(/部分结果[\s\S]*Warning: 额度不足/);
  output.attach({
    sessionSnapshot: { ...snapshot, messages: [{ id: "old", role: "assistant", parts: [], metadata: { notice } }] },
    segment: null,
  });
  expect(read().match(/Warning: 额度不足/g)).toHaveLength(1);
});

it("keeps settings pending beside steering until the matching capture", () => {
  const { output, ui, read } = display();
  output.state({
    ...snapshot,
    status: "running",
    turnId: "t",
    pendingInputs: [{ id: "a", turnId: "t", mode: "follow-up", state: "accepted", text: "纠正" }],
  });
  const settings = (effectiveAt: string, settingsRevision: string, reasoningEffort = "high") =>
    ui.onChunk({
      type: "data-session-settings",
      transient: true,
      data: { providerId: "model", authorizationMode: "full-access", reasoningEffort, settingsRevision, effectiveAt },
    });
  settings("next-step", "10");
  ui.onChunk({ type: "data-context-compaction", transient: true, data: { state: "started", phase: "step" } });
  ui.onChunk({
    type: "data-model-retry",
    transient: true,
    data: { state: "retrying", attempt: 1, maxAttempts: 5, reason: "timeout" },
  });
  expect(read()).toContain("Compacting context");
  settings("current-step", "9");
  settings("current-step", "10", "low");
  expect(read()).toContain("Settings will apply on the next model call");
  expect(read()).toMatch(/Steering: 纠正[\s\S]*\n\n Settings will apply on the next model call\n Compacting context\n/);
  settings("current-step", "10");
  settings("next-step", "9");
  expect(read()).not.toContain("Settings will apply");
  settings("next-step", "11");
  output.state({ ...snapshot, status: "waiting", turnId: "t" });
  expect(read()).toContain("Settings will apply");
  expect(read()).not.toContain("Compacting context");
  ui.onChunk({ type: "finish", messageMetadata: { status: "completed" } });
  expect(read()).not.toContain("Settings will apply");
});

it("displays a committed error once and keeps standalone host failures visible", () => {
  const { output, read } = display();
  const notice = { level: "error", code: "model_connection_failed", message: "连接失败" };
  const messageMetadata = { status: "failed", notice };
  const chunks: SessionChunk[] = [
    { type: "message-metadata", messageMetadata },
    { type: "error", errorText: notice.message },
    { type: "finish", messageMetadata, finishReason: "error" },
  ];
  output.attach({
    sessionSnapshot: { ...snapshot, status: "running", turnId: "a" },
    segment: { id: "one", chunks, nextIndex: 3 },
  });
  output.state({ ...snapshot, status: "error", turnId: "a", error: notice.message });
  const end = { type: "stream" as const, sessionId: snapshot.id, chunk: null };
  output.receive({ ...end, segmentId: "one", index: 3 });
  expect(read().match(/连接失败/g)).toHaveLength(1);
  output.start("two");
  output.state({ ...snapshot, status: "error", turnId: "b", error: "宿主异常" });
  output.receive({ ...end, segmentId: "two", index: 0 });
  expect(read()).toContain("Error: 宿主异常");
});

it("uses output padding for errors and keeps warnings inset without terminal controls", () => {
  const { ui, read } = display(undefined, 0);
  ui.diagnostic({ level: "error", code: "failed", message: "失败\u001b[2J" });
  ui.diagnostic({ level: "warning", code: "quota", message: "额度不足" });
  expect(read().split("\n")).toEqual(expect.arrayContaining(["Error: 失败[2J", " Warning: 额度不足"]));
});

it("pages through an approval without implicitly selecting or accepting it", () => {
  const { ui, key, read } = display();
  vi.spyOn(ui["renderer"].terminal, "rows", "get").mockReturnValue(24);
  const choose = vi.fn();
  ui.select({
    title: "授权",
    detail: "first line\n" + "command\n".repeat(40) + "last workdir",
    selected: -1,
    items: [{ label: "同意" }, { label: "拒绝" }],
    choose,
  });
  expect(read()).toContain("first line");
  expect(read()).not.toContain("last workdir");
  for (let i = 0; i < 10; i++) {
    key("\x1b[6~");
    read();
  }
  expect(read()).toContain("last workdir");
  expect(read()).not.toContain("first line");
  key("\r");
  expect(choose).not.toHaveBeenCalled();
  key("\x1b[B");
  key("\r");
  expect(choose).toHaveBeenCalledExactlyOnceWith(0);
});
it("shows the model snapshot during refresh, preserves search and ignores dismissed work", async () => {
  const { ui, key, read } = display();
  const item = {
    id: "a",
    model: "alpha",
    context_window_k: 500,
    is_default: false,
    is_enabled: true,
    provider_kind: "chat",
  };
  ui.models = [item];
  const pending = Promise.withResolvers<typeof ui.models>();
  const apply = vi.fn();
  const opening = settings("/model", snapshot, ui, () => pending.promise, apply);
  expect(read()).toContain("alpha");
  key("beta");
  pending.resolve([{ ...item, id: "b", model: "beta" }, item]);
  await opening;
  await setImmediate();
  expect(read()).toContain("beta");
  expect(read()).not.toContain("alpha");
  key("\r");
  expect(apply).toHaveBeenCalledExactlyOnceWith({ type: "model", providerId: "b", reasoningEffort: "medium" });
  const stale = Promise.withResolvers<typeof ui.models>();
  const dismissed = settings("/model", snapshot, ui, () => stale.promise, apply);
  key("\x1b");
  stale.resolve([item]);
  await dismissed;
  await setImmediate();
  expect(ui.busy).toBe(false);
  expect(ui.models[0]?.id).toBe("b");
});

it("keeps screenshots atomic through edits, undo, failed sends, and history without binding literal labels", async ({
  onTestFinished,
}) => {
  const { ui, output, read, key, submit } = display({ getImage: async () => new Uint8Array([1]), getText: vi.fn() });
  onTestFinished(ui.close);
  output.state(snapshot);
  key("前");
  key("\x16");
  await vi.waitFor(() => expect(read()).toContain("[Image #1]"));
  key("\x7f");
  expect(read()).not.toContain("[Image");
  key("\x1f");
  expect(read()).toContain("[Image #1]");
  key("\x16");
  await vi.waitFor(() => expect(read()).toContain("[Image #2]"));
  expect(read(18).replace(/\s/g, "")).toContain("[Image#1][Image#2]");
  key("\x1b[D");
  key("\x7f");
  expect(read()).toContain("[Image #1]");
  expect(read()).not.toContain("[Image #2]");
  key("\x1b[C");
  key("后");
  key("\r");
  const [line, , draft] = submit.mock.calls[0]!;
  expect(line).toBe("前[Image #1]后");
  const parts = draftParts(line, snapshot.workspace, draft.images);
  expect(parts).toEqual([
    { type: "text", text: "前" },
    { type: "file", path: expect.stringMatching(/screenshot-2\.png$/) },
    { type: "text", text: "后" },
  ]);
  ui.restore(draft.raw, "失败");
  expect(read()).toContain("[Image #1]");
  key("\r");
  key("\x1b[A");
  expect(read()).toContain("[Image #1]");
  key("\r");
  expect(submit.mock.calls.map(([value]) => value)).toEqual([line, line, line]);
  key("\x1b[200~[Image #1]\x1b[201~");
  key("\r");
  expect(submit).toHaveBeenLastCalledWith("[Image #1]");
});

it("keeps literal labels and folded text separate from a screenshot queued with Alt+Enter", async ({
  onTestFinished,
}) => {
  const { ui, output, read, key, submit } = display({ getImage: async () => new Uint8Array([1]), getText: vi.fn() });
  onTestFinished(ui.close);
  output.state({ ...snapshot, status: "running", turnId: "t" });
  const paragraph = "示例 [Image #1]\n".repeat(15) + "前";
  key("\x1b[200~" + paragraph + "\x1b[201~");
  key("\x16");
  await vi.waitFor(() => expect(read()).toContain("[Image #1]"));
  key("\x1b[D");
  key("\x1b[3~");
  expect(read()).not.toContain("[Image #1]");
  key("\x1f");
  expect(read()).toContain("[Image #1]");
  key("\x1b[C");
  key("后 @./test.ts");
  key("\x1b[13;3u");
  const [line, mode, draft] = submit.mock.calls[0]!;
  expect(mode).toBe("next-turn");
  expect(line).toBe(paragraph + "[Image #1]后 @./test.ts");
  expect(draftParts(line, snapshot.workspace, draft.images)).toEqual([
    { type: "text", text: paragraph },
    { type: "file", path: expect.stringMatching(/screenshot-1\.png$/) },
    { type: "text", text: "后 " },
    { type: "file", path: expect.stringMatching(/\/test\.ts$/) },
  ]);
});

it("cancels a pending selector with Ctrl+C without quitting the session", () => {
  const { ui, quit, key } = display();
  const pending = Promise.withResolvers<void>();
  ui.selectors.load("正在加载…", () => pending.promise, vi.fn());
  key("\x03");
  expect(quit).not.toHaveBeenCalled();
  expect(ui.busy).toBe(false);
  pending.resolve();
});

it("keeps screenshot positions when stripping the steering command", async ({ onTestFinished }) => {
  const { ui, output, read, key, submit } = display({ getImage: async () => new Uint8Array([1]), getText: vi.fn() });
  onTestFinished(ui.close);
  output.state({ ...snapshot, status: "running", turnId: "t" });
  key("\x1b[200~/steer   示例 [Image #1] 对比\x1b[201~");
  key("\x16");
  await vi.waitFor(() => expect(read()).toContain("对比[Image #1]"));
  key("。");
  key("\r");
  const [line, mode, draft] = submit.mock.calls[0]!;
  const session = new AgentSession(vi.fn(), snapshot.id, output);
  const send = vi.spyOn(session, "send").mockResolvedValue();
  await handleCommand({ type: "input", target: "t", line, mode, draft }, session, ui, vi.fn(), vi.fn());
  expect(send).toHaveBeenCalledExactlyOnceWith(
    [
      { type: "text", text: "示例 [Image #1] 对比" },
      { type: "file", path: expect.stringMatching(/screenshot-1\.png$/) },
      { type: "text", text: "。" },
    ],
    "t",
    undefined,
  );
});

it("reserves literal labels when round-tripping images through the external editor", () => {
  const attachments = new EditorAttachments();
  const literal = "示例 [Image #1] ";
  const raw = literal + attachments.attach("/tmp/private.png", literal);
  const { content, restore } = attachments.externalEdit(raw);
  expect(content).toBe(literal + "[Image #2]");
  expect(restore(content + "。")).toBe(raw + "。");
  expect(restore(literal)).toBe(literal);
  expect(restore(content + "[Image #2]")).toBe(content + "[Image #2]");
});
