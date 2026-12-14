import type { LocalSessionState } from "@repo/runtime-local/bridge";

import type { Terminal } from "#tui";

// Only the program state reaches OSC 7501. Never include prompts, paths or responses.
export class ProgramStatusReporter {
  private reported?: LocalSessionState["status"];
  constructor(
    private readonly getTerminal: () => Terminal,
    private readonly showProgress: () => boolean,
  ) {}
  setProgress(enabled: boolean) {
    if (this.reported === "running") this.getTerminal().setProgress(enabled);
  }
  resume() {
    if (this.showProgress() && this.reported === "running") this.getTerminal().setProgress(true);
  }
  report(status?: LocalSessionState["status"]) {
    if (this.reported === status) return false;
    const previous = this.reported;
    this.reported = status;
    const terminal = this.getTerminal();
    if (this.showProgress() && (previous === "running" || status === "running"))
      terminal.setProgress(status === "running");
    terminal.setProgramStatus({
      app: "baymax",
      state: !status
        ? "clear"
        : status === "running"
          ? "working"
          : status === "waiting"
            ? "blocked"
            : status === "error"
              ? "error"
              : status === "idle" && previous
                ? "done"
                : "idle",
    });
    return true;
  }
}
