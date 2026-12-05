import { CommandSessions } from "./command-sessions.js";
import { ProcessManager } from "./process-manager.js";

/** Terminal and process services owned by one logical Turn. */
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

/** Owns exactly one terminal/process registry for each logical Turn.
 * Physical attempts borrow the registry; only the logical Turn terminal path
 * removes and closes it. */
export class CodexTurnServiceRegistry {
  private readonly turns = new Map<string, CodexTurnServices>();

  forTurn(turnId: string): CodexTurnServices {
    let services = this.turns.get(turnId);
    if (!services) {
      services = new CodexTurnServices();
      this.turns.set(turnId, services);
    }
    return services;
  }

  async closeTurn(turnId: string): Promise<void> {
    const services = this.turns.get(turnId);
    if (!services) return;
    this.turns.delete(turnId);
    await services.close();
  }

  async close(): Promise<void> {
    const services = [...this.turns.values()];
    this.turns.clear();
    await Promise.all(services.map((entry) => entry.close()));
  }
}
