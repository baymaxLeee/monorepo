import { CommandSessions } from "./command-sessions.js";
import { applyAdditionalPermissions, type AdditionalPermissionProfile, type PermissionProfile } from "./permissions.js";
import { ProcessManager } from "./process-manager.js";

/** Services with session lifetime, independent of the current model Turn. */
export class SessionServices {
  readonly commands = new CommandSessions();
  readonly processes = new ProcessManager();
  private permissionGrants: AdditionalPermissionProfile = {};

  applyPermissionGrants(profile: PermissionProfile) {
    return applyAdditionalPermissions(profile, this.permissionGrants);
  }

  grantPermissions(permissions: AdditionalPermissionProfile) {
    const read = new Set([
      ...(this.permissionGrants.file_system?.read ?? []),
      ...(permissions.file_system?.read ?? []),
    ]);
    const write = new Set([
      ...(this.permissionGrants.file_system?.write ?? []),
      ...(permissions.file_system?.write ?? []),
    ]);
    this.permissionGrants = {
      ...(read.size || write.size
        ? { file_system: { ...(read.size ? { read: [...read] } : {}), ...(write.size ? { write: [...write] } : {}) } }
        : {}),
      ...(this.permissionGrants.network || permissions.network ? { network: { enabled: true } } : {}),
    };
  }

  async close() {
    const drained = this.commands.close();
    this.processes.closeAll();
    await drained;
  }
}
