import { basename } from "node:path";

import type { LocalSessionState } from "@repo/runtime-local/bridge";

import { stripTerminalSequences, type Terminal } from "#tui";

type TerminalSession = Pick<LocalSessionState, "status" | "title" | "workspace">;
const frames = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";

function titlePart(value: string) {
  return stripTerminalSequences(value)
    .replace(/\s+/gu, " ")
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    .trim();
}

function sessionTitle({ title, workspace }: TerminalSession) {
  const name = titlePart(title) || "comer";
  const project = titlePart(basename(workspace));
  return project ? `${name} | ${project}` : name;
}

// Only the program state reaches OSC 7501. Never include prompts, paths or responses.
export class ProgramStatusReporter {
  private reported?: LocalSessionState["status"];
  private title = "";
  private frame = 0;
  private animation?: NodeJS.Timeout;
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
  private writeTitle() {
    const prefix =
      this.reported === "running" ? frames[this.frame] + " " : this.reported === "waiting" ? "[!] Needs input " : "";
    this.getTerminal().setTitle(prefix + this.title);
  }
  report(session?: TerminalSession) {
    const status = session?.status;
    const title = session ? sessionTitle(session) : "";
    const previous = this.reported;
    if (previous === status && title === this.title) return false;
    this.title = title;
    this.reported = status;
    if (previous !== status) {
      clearInterval(this.animation);
      this.animation = undefined;
      this.frame = 0;
      if (status === "running") {
        // A tab animation must not invalidate or lay out the transcript.
        this.animation = setInterval(() => {
          this.frame = (this.frame + 1) % frames.length;
          this.writeTitle();
        }, 100).unref();
      }
    }
    this.writeTitle();
    if (previous === status) return false;
    const terminal = this.getTerminal();
    if (this.showProgress() && (previous === "running" || status === "running"))
      terminal.setProgress(status === "running");
    terminal.setProgramStatus({
      app: "comer",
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
