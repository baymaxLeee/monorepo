import "./process-output";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { LocalAuth } from "@repo/local-agent-runtime/auth";
import { LocalClient } from "@repo/local-agent-runtime/client";
import { resolveRuntimeHome } from "@repo/local-agent-runtime/home";
import { type PackagedPlatform, platformLaunch, platformUrl } from "@repo/local-agent-runtime/platform-url";
import type { LocalMethod } from "@repo/local-agent-runtime/protocol";
import { app, BrowserWindow, dialog, ipcMain, Menu, net, protocol, shell } from "electron";
import { z } from "zod";

import { APP_ORIGIN, APP_SCHEME, APP_URL, registerEmbeddedPlatform } from "./embedded-platform";
import { LocalPreviewRegistry } from "./local-preview";
import { selectPlatform } from "./platform-selector";

if (!app.isReady())
  protocol.registerSchemesAsPrivileged([
    { scheme: APP_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
  ]);

const argument = (name: string) => process.argv.find((value) => value.startsWith(`--${name}=`))?.slice(name.length + 3);
if (argument("user-data")) app.setPath("userData", argument("user-data")!);
const directory = __dirname;
const unpackedDirectory = directory.replace(/([/\\])app\.asar([/\\])/, "$1app.asar.unpacked$2");
let window: BrowserWindow | null = null,
  runtime: LocalClient | null = null,
  quitting = false;
let authReady: Promise<unknown> = Promise.resolve();
let signedIn = false;

async function start() {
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
          message: "Platform 地址无效",
          detail: error instanceof Error ? error.message : "请填写 Platform 根地址",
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
  const runtimeHome = resolveRuntimeHome();
  if (!app.requestSingleInstanceLock({ origin: url.origin })) {
    app.quit();
    return;
  }
  let refreshTimer: NodeJS.Timeout | undefined;
  const auth: LocalAuth = new LocalAuth(
    url.origin,
    async (scope, credentials) => {
      signedIn = false;
      clearTimeout(refreshTimer);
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
                signedIn = false;
                clearTimeout(refreshTimer);
                authReady = auth.clear().catch(() => undefined);
              }
              if (event.type === "session-removed") previews.revokeSession(event.sessionId);
              if (window && !window.isDestroyed() && isRendererUrl(window.webContents.getURL()))
                window.webContents.send("desktop:event", event);
            },
            { expectedScope: scope, profile: app.getPath("userData") },
          );
        }
        signedIn = true;
        const remaining = Date.parse(credentials.expiresAt) - Date.now();
        if (remaining > 0 && remaining <= 2 ** 31 - 1) {
          refreshTimer = setTimeout(
            () => {
              if (!runtime?.connected || auth.identity() !== scope || quitting) return;
              const refresh = auth.refresh();
              authReady = refresh;
              void refresh.catch(() => {
                if (authReady === refresh) authReady = auth.clear().catch(() => undefined);
              });
            },
            Math.max(remaining - 30_000, remaining / 2),
          );
          refreshTimer.unref();
        }
      } else {
        previews.clear();
        await runtime?.close();
        runtime = null;
      }
    },
    net.fetch.bind(net),
  );
  const id = z.string().uuid();
  const file = z.strictObject({ id, path: z.string().max(4096) });
  ipcMain.handle("desktop:invoke", async (event, method: unknown, payload: unknown) => {
    if (
      !window ||
      event.sender !== window.webContents ||
      event.senderFrame !== window.webContents.mainFrame ||
      !isRendererUrl(event.senderFrame.url)
    )
      throw new Error("拒绝非 Platform 主页面的本地调用");
    if (method === "info")
      return { platform: process.platform, localAvailable: process.platform === "darwin", origin: url.origin };
    if (method === "bindSession") {
      const p = z
        .strictObject({ accessToken: z.string().min(1).max(16_384), expiresAt: z.iso.datetime({ offset: true }) })
        .parse(payload);
      authReady = auth.bind(p.accessToken, p.expiresAt);
      return authReady;
    }
    if (method === "refreshSession") {
      authReady = auth.refresh();
      return authReady;
    }
    if (method === "clearSession") {
      authReady = auth.clear();
      return authReady;
    }
    await authReady;
    if (!signedIn) throw new Error("请先登录并选择组织工作区");
    if (process.platform !== "darwin") throw new Error("本地模式目前仅支持 macOS");
    const scope = auth.identity();
    const assertScope = async () => {
      await authReady;
      if (!signedIn || auth.identity() !== scope) throw new Error("登录身份已改变，请重试");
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
      case "getFeedbackTarget":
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
      title: "Monorepo",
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
    window.on("closed", () => {
      window = null;
    });
    void window.loadURL(rendererUrl).catch(async () => {
      await dialog.showMessageBox({
        type: "error",
        message: "无法打开 Platform",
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
            label: "重新加载 Platform",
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
    message: "桌面应用启动失败",
    detail: error instanceof Error ? error.message : "未知错误",
  });
  app.quit();
});
