import { CommandSessions } from "./command-sessions.js";
import { ProcessManager } from "./process-manager.js";

/** Services with session lifetime, independent of the current model Turn. */
export class CodexSessionServices {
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
