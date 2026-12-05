import { CommandSessions } from "./command-sessions.js";
import { ProcessManager } from "./process-manager.js";

/** Terminal and process services owned by one live physical Turn owner. */
export class CodexTurnServices {
  readonly commands = new CommandSessions();
  readonly processes = new ProcessManager();

  async stopProcesses() {
    const drained = this.commands.revoke();
    this.processes.closeAll();
    await drained;
  }

  async close() {
    const drained = this.commands.close();
    this.processes.closeAll();
    await drained;
  }
}
