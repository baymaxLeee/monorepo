import { dialog, shell, systemPreferences, type BrowserWindow } from "electron";
import { beforeEach, expect, it, vi } from "vitest";

import { DesktopPermissions } from "../electron/desktop-permissions";

vi.mock("electron", () => ({
  app: { getPath: () => "/tmp/development/Comer.app/Contents/MacOS/Comer" },
  dialog: { showMessageBox: vi.fn(), showErrorBox: vi.fn() },
  shell: { openExternal: vi.fn(), showItemInFolder: vi.fn() },
  systemPreferences: { isTrustedAccessibilityClient: vi.fn(() => false), getMediaAccessStatus: vi.fn(() => "denied") },
}));

const window = { isDestroyed: () => false } as BrowserWindow;
const access = { type: "desktop-permission-required", sessionId: "active", permission: "accessibility" } as const;
const recording = { ...access, permission: "screenRecording" } as const;
const accept = { response: 0, checkboxChecked: true };
beforeEach(() => {
  vi.resetAllMocks();
});

it("ignores a stale notification if the corresponding macOS permission is already granted", async () => {
  const guide = new DesktopPermissions(27);
  vi.mocked(systemPreferences.isTrustedAccessibilityClient).mockReturnValue(true);
  vi.mocked(systemPreferences.getMediaAccessStatus).mockReturnValue("granted");
  await guide.show(window, access);
  await guide.show(window, recording);
  expect(systemPreferences.isTrustedAccessibilityClient).toHaveBeenCalledWith(false);
  expect(systemPreferences.getMediaAccessStatus).toHaveBeenCalledWith("screen");
  expect(dialog.showMessageBox).not.toHaveBeenCalled();
  expect(shell.openExternal).not.toHaveBeenCalled();
  expect(shell.showItemInFolder).not.toHaveBeenCalled();
});

it("does not send the user back to settings if access changes while the sheet is open", async () => {
  const guide = new DesktopPermissions(27);
  vi.mocked(dialog.showMessageBox).mockResolvedValue(accept);
  const pending = guide.show(window, access);
  vi.mocked(systemPreferences.isTrustedAccessibilityClient).mockReturnValue(true);
  await pending;
  expect(dialog.showMessageBox).toHaveBeenCalledOnce();
  expect(shell.openExternal).not.toHaveBeenCalled();
  expect(shell.showItemInFolder).not.toHaveBeenCalled();
});

it("offers the specific settings pane and reveals the running development bundle only on request", async () => {
  const guide = new DesktopPermissions(27);
  vi.mocked(dialog.showMessageBox)
    .mockResolvedValueOnce(accept)
    .mockResolvedValueOnce({ ...accept, checkboxChecked: false });
  await guide.show(window, access);
  expect(dialog.showMessageBox).toHaveBeenCalledWith(
    window,
    expect.objectContaining({
      detail: expect.stringMatching(/隐私与安全性.*设备控制.*Comer/u),
      buttons: ["打开系统设置", "稍后再说"],
      cancelId: 1,
    }),
  );
  expect(shell.showItemInFolder).toHaveBeenCalledWith("/tmp/development/Comer.app");
  expect(shell.openExternal).toHaveBeenCalledWith(
    "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_Accessibility",
  );
  await guide.show(window, recording);
  expect(dialog.showMessageBox).toHaveBeenLastCalledWith(
    window,
    expect.objectContaining({ message: expect.stringContaining("录屏") }),
  );
  expect(shell.openExternal).toHaveBeenLastCalledWith(
    "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_ScreenCapture",
  );
  expect(shell.showItemInFolder).toHaveBeenCalledTimes(1);
});

it("does not stack sheets or open settings on dismissal, and lets the next attempt ask again", async () => {
  const guide = new DesktopPermissions(13);
  vi.mocked(dialog.showMessageBox).mockResolvedValue({ response: 1, checkboxChecked: true });
  await Promise.all([guide.show(window, access), guide.show(window, access)]);
  expect(dialog.showMessageBox).toHaveBeenCalledTimes(1);
  await guide.show(window, access);
  expect(dialog.showMessageBox).toHaveBeenCalledTimes(2);
  expect(shell.showItemInFolder).not.toHaveBeenCalled();
  expect(shell.openExternal).not.toHaveBeenCalled();
});

it("ignores a late confirmation after session removal or sign-out", async () => {
  const guide = new DesktopPermissions(15);
  vi.mocked(dialog.showMessageBox).mockResolvedValue(accept);
  const removed = guide.show(window, access);
  guide.clear("active");
  const next = guide.show(window, recording);
  guide.clear();
  await Promise.all([removed, next]);
  expect(shell.openExternal).not.toHaveBeenCalled();
  expect(shell.showItemInFolder).not.toHaveBeenCalled();
});

it("gives a manual route when macOS cannot open the pane", async () => {
  const guide = new DesktopPermissions(15);
  vi.mocked(dialog.showMessageBox).mockResolvedValue(accept);
  vi.mocked(shell.openExternal).mockRejectedValue(new Error("unavailable"));
  await guide.show(window, recording);
  expect(dialog.showErrorBox).toHaveBeenCalledWith(
    "无法打开系统设置",
    expect.stringMatching(/隐私与安全性.*录屏.*Comer/u),
  );
});
