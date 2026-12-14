import { spawn } from "node:child_process";

export function openBrowser(target: string): void {
  if (!/^https?:\/\//i.test(target) || !URL.canParse(target)) return;
  const cmd = "open";
  const args = [target];
  spawn(cmd, args, { stdio: "ignore", detached: true, cwd: "/" })
    .on("error", () => {})
    .unref();
}
