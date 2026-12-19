import { resolve } from "node:path";

import type { LocalEvent } from "@repo/runtime-local/bridge";
import { app, dialog, shell, systemPreferences, type BrowserWindow } from "electron";

type PermissionRequest = Extract<LocalEvent, { type: "desktop-permission-required" }>;

/** Only the local worker can report missing access. The renderer never supplies a URL or application path. */
export class DesktopPermissions {
  private pending?: { sessionId: string; controller: AbortController };

  constructor(private readonly macOS = Number.parseInt(process.getSystemVersion(), 10)) {}

  clear(sessionId?: string) {
    if (sessionId && this.pending?.sessionId !== sessionId) return;
    this.pending?.controller.abort();
    this.pending = undefined;
  }

  async show(window: BrowserWindow, { sessionId, permission }: PermissionRequest) {
    if (this.pending || window.isDestroyed()) return;
    if (permission !== "accessibility" && permission !== "screenRecording") return;
    // A worker notification may arrive after the user granted Comer access. Only the worker can approve execution.
    const control = permission === "accessibility";
    const granted = () =>
      control
        ? systemPreferences.isTrustedAccessibilityClient(false)
        : systemPreferences.getMediaAccessStatus("screen") === "granted";
    if (granted()) return;
    const controller = new AbortController();
    this.pending = { sessionId, controller };
    const { signal } = controller;
    const { macOS } = this;
    const section = control
      ? macOS >= 27
        ? "设备控制和数据访问"
        : "辅助功能"
      : macOS >= 14
        ? "录屏与系统录音"
        : "屏幕录制";
    const location = "系统设置 → 隐私与安全性 → " + section;
    const pane = control ? "Privacy_Accessibility" : "Privacy_ScreenCapture";
    const settings = macOS >= 13 ? "com.apple.settings.PrivacySecurity.extension" : "com.apple.preference.security";
    try {
      const choice = await dialog.showMessageBox(window, {
        type: "info",
        message: control ? "操作 Mac 需要辅助功能权限" : "截取窗口需要录屏权限",
        detail: `请在「${location}」中开启 Comer。列表里没有 Comer 时，可以从访达拖入。\n\n开启后回到对话说“继续”。若已有权限仍提示，请退出所有 Comer 客户端，先重开桌面应用。`,
        buttons: ["打开系统设置", "稍后再说"],
        defaultId: 0,
        cancelId: 1,
        checkboxLabel: "同时在访达中显示 Comer.app",
        checkboxChecked: process.defaultApp === true,
        signal,
      });
      if (signal.aborted || window.isDestroyed() || choice.response !== 0 || granted()) return;
      if (choice.checkboxChecked) shell.showItemInFolder(resolve(app.getPath("exe"), "../../.."));
      await shell.openExternal(`x-apple.systempreferences:${settings}?${pane}`);
    } catch {
      if (!signal.aborted && !window.isDestroyed())
        dialog.showErrorBox("无法打开系统设置", `请手动前往「${location}」，为 Comer 开启权限后再试。`);
    } finally {
      if (this.pending?.controller === controller) this.pending = undefined;
    }
  }
}
