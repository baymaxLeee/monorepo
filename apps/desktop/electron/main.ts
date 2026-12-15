import "./process-output";
import { lstatSync, mkdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { LocalAuth, scheduleRefresh, TransientAuthError } from "@repo/runtime-local/auth";
import type { DesktopRefreshResult } from "@repo/runtime-local/bridge";
import { LocalClient } from "@repo/runtime-local/client";
import { desktopProfileDirectory, ensureRuntimeHome, resolveRuntimeHome } from "@repo/runtime-local/home";
import { nativeLogin, WorkspaceDenied } from "@repo/runtime-local/native-login";
import { type PackagedPlatform, platformLaunch, platformUrl } from "@repo/runtime-local/platform-url";
import type { LocalMethod } from "@repo/runtime-local/protocol";
import { app, BrowserWindow, dialog, ipcMain, Menu, net, protocol, shell } from "electron";
import { z } from "zod";

import manifest from "../package.json" with { type: "json" };
import { APP_ORIGIN, APP_SCHEME, APP_URL, registerEmbeddedPlatform } from "./embedded-platform";
import { LocalPreviewRegistry } from "./local-preview";
import { selectPlatform } from "./platform-selector";

if (!app.isReady())
  protocol.registerSchemesAsPrivileged([
    { scheme: APP_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
  ]);

const argument = (name: string) => process.argv.find((value) => value.startsWith(`--${name}=`))?.slice(name.length + 3);
app.setName(manifest.productName);
const directory = __dirname;
const unpackedDirectory = directory.replace(/([/\\])app\.asar([/\\])/, "$1app.asar.unpacked$2");
let window: BrowserWindow | null = null,
  runtime: LocalClient | null = null,
  quitting = false;

async function start() {
  const { directory: runtimeHome } = ensureRuntimeHome(resolveRuntimeHome());
  const profile = desktopProfileDirectory(runtimeHome);
  mkdirSync(profile, { recursive: true, mode: 0o700 });
  const info = lstatSync(profile);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0)
    throw new Error("请检查 Comer 桌面配置目录权限");
  app.setPath("userData", profile);
  app.setPath("sessionData", profile);
  app.setAppLogsPath(join(profile, "logs"));

  const packaged = await readFile(join(directory, "platform.json"), "utf8")
    .then((text) => JSON.parse(text) as PackagedPlatform)
    .catch(() => null);
  const launch = platformLaunch(argument("platform-url"), packaged, process.argv.includes("--allow-http"));
  let url = platformUrl(launch.url, launch.allowHttp);
  await app.whenReady();
  if (launch.prompt) {
    let selected = await selectPlatform(url.href, launch.allowHttp);
    while (selected) {
      try {
        url = platformUrl(selected.url, selected.allowHttp);
        break;
      } catch (error) {
        await dialog.showMessageBox({
          type: "error",
          message: "Comer 地址无效",
          detail: error instanceof Error ? error.message : "请填写 Comer 根地址",
        });
        selected = await selectPlatform(selected.url, selected.allowHttp);
      }
    }
    if (!selected) {
      app.quit();
      return;
    }
  }
  const rendererOrigin = launch.embedded ? APP_ORIGIN : url.origin;
  const rendererUrl = launch.embedded ? APP_URL : url.href;
  const isRendererUrl = (value: string) =>
    launch.embedded ? value === APP_ORIGIN || value.startsWith(`${APP_ORIGIN}/`) : new URL(value).origin === url.origin;
  const previews = new LocalPreviewRegistry();
  registerEmbeddedPlatform(
    protocol,
    net.fetch.bind(net),
    launch.embedded ? join(directory, "renderer") : null,
    url.origin,
    rendererOrigin,
    (request) => previews.respond(request),
  );
  if (!app.requestSingleInstanceLock({ origin: url.origin })) {
    app.quit();
    return;
  }
  const lifetime = new AbortController();
  const native = nativeLogin(url.origin, lifetime.signal);
  let pendingLogin: AbortController | undefined;
  app.once("before-quit", () => lifetime.abort());
  let authReady = Promise.resolve();
  let cancelRefresh: (() => void) | undefined;
  const auth: LocalAuth = new LocalAuth(url.origin, async (scope, credentials) => {
    if (scope && credentials && process.platform === "darwin") {
      const login = { origin: url.origin, ...credentials };
      if (runtime?.connected && auth.identity() === scope) {
        await runtime.authorize(login);
      } else {
        previews.clear();
        await runtime?.close();
        runtime = await LocalClient.open(
          unpackedDirectory,
          runtimeHome,
          login,
          (event) => {
            if (event.type === "runtime-error" && !runtime?.connected) {
              cancelRefresh?.();
              authReady = auth.clear().catch(() => undefined);
            }
            if (event.type === "session-removed") previews.revokeSession(event.sessionId);
            if (window && !window.isDestroyed() && isRendererUrl(window.webContents.getURL()))
              window.webContents.send("desktop:event", event);
          },
          { expectedScope: scope },
        );
      }
    } else {
      previews.clear();
      await runtime?.close();
      runtime = null;
    }
  });

  // The caller receives the operation's error. Unrelated IPC waits only
  // for its effects to settle, then checks the current authenticated scope.
  function update<T>(operation: Promise<T>) {
    cancelRefresh?.();
    const settled = operation
      .then(
        () => undefined,
        async (error) => {
          if (authReady !== settled) return;
          if (
            (error instanceof TransientAuthError || error instanceof WorkspaceDenied) &&
            auth.valid() &&
            runtime?.connected
          )
            return;
          await auth.clear().catch(() => undefined);
        },
      )
      .then(() => {
        if (authReady !== settled || !auth.valid() || !runtime?.connected || quitting) return;
        cancelRefresh = scheduleRefresh(auth.expiresAt, () => {
          if (authReady === settled && !quitting) void refresh();
        });
      });
    authReady = settled;
    return operation;
  }

  async function refresh(rejectedToken?: string): Promise<DesktopRefreshResult> {
    if (rejectedToken) auth.reject(rejectedToken);
    try {
      const session = await update(
        auth.refresh((rejected) => native.authenticate(undefined, rejected ?? rejectedToken)),
      );
      return { status: "ok", session };
    } catch (error) {
      return { status: error instanceof TransientAuthError ? "transient" : "signed-out" };
    }
  }
  const id = z.string().uuid();
  const file = z.strictObject({ id, path: z.string().max(4096) });
  ipcMain.handle("desktop:invoke", async (event, method: unknown, payload: unknown) => {
    if (
      !window ||
      event.sender !== window.webContents ||
      event.senderFrame !== window.webContents.mainFrame ||
      !isRendererUrl(event.senderFrame.url)
    )
      throw new Error("拒绝非 Comer 主页面的本地调用");
    if (method === "info")
      return { platform: process.platform, localAvailable: process.platform === "darwin", origin: url.origin };
    if (method === "login") {
      pendingLogin?.abort();
      const controller = new AbortController();
      pendingLogin = controller;
      try {
        return await update(
          auth.refresh(
            () => native.authenticate((link) => shell.openExternal(link), undefined, controller.signal),
            true,
          ),
        );
      } finally {
        if (pendingLogin === controller) pendingLogin = undefined;
      }
    }
    if (method === "cancelLogin") {
      pendingLogin?.abort();
      return;
    }
    if (method === "logout") {
      pendingLogin?.abort();
      cancelRefresh?.();
      const clear = auth.clear();
      authReady = clear.catch(() => undefined);
      await Promise.all([clear, native.logout()]);
      return;
    }
    if (method === "switchWorkspace") {
      const workspaceId = z.string().trim().min(1).parse(payload);
      return update(auth.refresh(() => native.switchWorkspace(workspaceId), true));
    }
    if (method === "refreshSession") {
      const rejectedToken = z.string().min(1).max(16384).optional().parse(payload);
      return refresh(rejectedToken);
    }
    await authReady;
    if (!auth.valid()) throw new Error("请先登录并选择组织工作区");
    if (process.platform !== "darwin") throw new Error("本地模式目前仅支持 macOS");
    const scope = auth.identity();
    const assertScope = async () => {
      await authReady;
      if (!auth.valid() || auth.identity() !== scope) throw new Error("登录身份已改变，请重试");
    };
    const scopedCall = async <T = unknown>(operation: LocalMethod, input?: unknown): Promise<T> => {
      await assertScope();
      const result = await runtime!.call<T>(operation, input);
      await assertScope();
      return result;
    };
    switch (method) {
      case "list":
      case "projects":
      case "listLocalPlugins":
      case "create":
      case "discardEmpty":
      case "callAppTool":
      case "cancelAppCall":
      case "workspaceFilePath":
      case "importAttachment":
      case "get":
      case "openStream":
      case "stop":
      case "changeHistory":
      case "openDelegatedTaskStream":
      case "closeDelegatedTaskStream":
      case "listFeedback":
      case "setFeedback":
      case "forkSession":
      case "send":
      case "submitInteractionResponse":
      case "submitRunInput":
      case "setAuthorizationMode":
      case "setModelBinding":
      case "listFiles":
      case "writeFile":
        return scopedCall(method, payload);
      case "importLocalPlugin": {
        if (!scope) throw new Error("请先登录");
        const selected = await dialog.showOpenDialog(window, {
          title: "导入本地插件",
          properties: ["openDirectory"],
        });
        if (selected.canceled || !selected.filePaths[0]) return null;
        return scopedCall(method, selected.filePaths[0]);
      }
      case "selectWorkspace": {
        const selected = await dialog.showOpenDialog(window, {
          title: "选择 Agent 可以修改的项目目录",
          properties: ["openDirectory", "createDirectory"],
        });
        if (selected.canceled || !selected.filePaths[0]) return null;
        const permission = await dialog.showMessageBox(window, {
          type: "question",
          title: "授权本地工作目录",
          message: "允许本地助手读取和修改此目录？",
          detail: `${selected.filePaths[0]}\n\n文件和会话保存在本机。用于推理的内容会发送给平台配置的模型；命令可以联网，但始终只能访问此授权目录。`,
          buttons: ["取消", "允许使用此项目"],
          defaultId: 0,
          cancelId: 0,
        });
        if (permission.response !== 1) return null;
        await scopedCall("grantWorkspace", selected.filePaths[0]);
        return selected.filePaths[0];
      }
      case "remove": {
        const sessionId = id.parse(payload);
        const confirmed = await dialog.showMessageBox(window, {
          type: "question",
          message: "删除本地会话记录？工作目录中的文件会保留。",
          buttons: ["取消", "删除记录"],
          defaultId: 0,
          cancelId: 0,
        });
        if (confirmed.response !== 1) return false;
        await scopedCall("remove", sessionId);
        previews.revokeSession(sessionId);
        return true;
      }
      case "readFile": {
        const request = file.parse(payload);
        const result = await scopedCall<unknown>(method, request);
        const binary = z
          .strictObject({
            kind: z.literal("binary"),
            path: z.string().min(1).max(4096),
            device: z.number().int().nonnegative(),
            inode: z.number().int().nonnegative(),
            mediaType: z.string().min(1),
          })
          .safeParse(result);
        if (!binary.success) return result;
        return {
          kind: "binary",
          previewUrl: previews.issue(request.id, binary.data.path, binary.data.mediaType, {
            device: binary.data.device,
            inode: binary.data.inode,
          }),
          mediaType: binary.data.mediaType,
        };
      }
      default:
        throw new Error("未开放的桌面能力");
    }
  });
  const createWindow = () => {
    window = new BrowserWindow({
      width: 1280,
      height: 900,
      minWidth: 800,
      minHeight: 600,
      title: manifest.productName,
      show: false,
      webPreferences: {
        preload: join(directory, "preload.cjs"),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        navigateOnDragDrop: false,
        additionalArguments: [`--desktop-origin=${encodeURIComponent(rendererOrigin)}`],
      },
    });
    window.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    window.webContents.on("will-navigate", (event, target) => {
      const parsed = new URL(target);
      if (!isRendererUrl(target)) {
        event.preventDefault();
        if (["https:", "http:"].includes(parsed.protocol)) void shell.openExternal(target);
      }
    });
    window.webContents.on("will-redirect", (event, target) => {
      if (!isRendererUrl(target)) event.preventDefault();
    });
    window.webContents.on("will-prevent-unload", (event) => {
      if (
        window &&
        dialog.showMessageBoxSync(window, {
          type: "question",
          message: "放弃未保存的本地文件草稿？",
          buttons: ["继续编辑", "放弃并离开"],
          defaultId: 0,
          cancelId: 0,
        }) === 1
      )
        event.preventDefault();
    });
    window.once("ready-to-show", () => window?.show());
    window.webContents.on("did-start-navigation", (_event, _url, inPlace, mainFrame) => {
      if (mainFrame && !inPlace) pendingLogin?.abort();
    });
    window.on("closed", () => {
      pendingLogin?.abort();
      window = null;
    });
    void window.loadURL(rendererUrl).catch(async () => {
      await dialog.showMessageBox({
        type: "error",
        message: "无法打开 Comer",
        detail: launch.embedded
          ? `无法读取安装包内前端资源；API 后端为 ${url.origin}。`
          : `请确认 ${url.origin} 已启动，然后通过菜单重新加载。`,
      });
      window?.show();
    });
  };
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      { role: "appMenu" },
      { role: "editMenu" },
      {
        label: "视图",
        submenu: [
          {
            label: "重新加载 Comer",
            accelerator: "CmdOrCtrl+R",
            click: () => {
              if (window) void window.loadURL(rendererUrl);
            },
          },
          { role: "toggleDevTools" },
          { role: "resetZoom" },
          { role: "zoomIn" },
          { role: "zoomOut" },
        ],
      },
      { role: "windowMenu" },
    ]),
  );
  app.on("second-instance", () => {
    if (!window) createWindow();
    window?.show();
    window?.focus();
  });
  app.on("activate", () => {
    if (!window) createWindow();
  });
  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });
  createWindow();
}
app.on("will-quit", (event) => {
  if (quitting || !runtime) return;
  event.preventDefault();
  quitting = true;
  void runtime
    .close()
    .catch(() => undefined)
    .finally(() => app.quit());
});
void start().catch(async (error: unknown) => {
  await app.whenReady();
  await dialog.showMessageBox({
    type: "error",
    message: "Comer 启动失败",
    detail: error instanceof Error ? error.message : "未知错误",
  });
  app.quit();
});
