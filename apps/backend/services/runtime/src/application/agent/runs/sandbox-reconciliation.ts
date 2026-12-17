export interface SandboxScope {
  session_id: string;
  run_id: string;
  attempt_epoch: string;
  workspace_generation: string;
}

export interface WorkspaceFinalizationSummary {
  manifestSha256: string;
  files: number;
  bytes: number;
  created: number;
  updated: number;
  deleted: number;
}

export interface SandboxTerminalRecord {
  outcome: "retained" | "destroyed" | "resource_missing" | "superseded";
  finalization?: WorkspaceFinalizationSummary;
}

export interface ReleasingSandboxExecution {
  scope: SandboxScope;
  sandboxId: string | null;
  state: string;
}

export interface SandboxExecutionReconcilerDependencies {
  list(): Promise<ReleasingSandboxExecution[]>;
  detach(scope: SandboxScope, sandboxId: string): Promise<void>;
  finalize(scope: SandboxScope, sandboxId: string): Promise<WorkspaceFinalizationSummary>;
  retain(scope: SandboxScope, sandboxId: string): Promise<void>;
  releasing(scope: SandboxScope, error?: unknown): Promise<void>;
  destroy(scope: SandboxScope): Promise<void>;
  released(scope: SandboxScope, terminal: SandboxTerminalRecord): Promise<void>;
  failed(scope: SandboxScope, error: unknown): Promise<void>;
}

export async function reconcileUnownedSandboxes(
  classify: (error: unknown) => "resource_missing" | "superseded" | undefined,
  deps: SandboxExecutionReconcilerDependencies,
) {
  const executions = await deps.list();
  const results = await Promise.allSettled(
    executions.map(async ({ scope, sandboxId, state }) => {
      try {
        if (state === "finalizing" || state === "detaching") {
          if (!sandboxId) throw new Error("finalizing sandbox execution has no resource id");
          try {
            if (state === "detaching") return await deps.detach(scope, sandboxId);
            const finalization = await deps.finalize(scope, sandboxId);
            await deps.retain(scope, sandboxId);
            await deps.released(scope, { outcome: "retained", finalization });
          } catch (error) {
            const outcome = classify(error);
            if (!outcome) throw error;
            await deps.released(scope, {
              outcome,
            });
          }
          return;
        }
        let terminal: SandboxTerminalRecord = { outcome: "destroyed" };
        try {
          await deps.destroy(scope);
        } catch (error) {
          const outcome = classify(error);
          if (!outcome) throw error;
          terminal = {
            outcome,
          };
        }
        await deps.released(scope, terminal);
      } catch (error) {
        await deps.failed(scope, error);
      }
    }),
  );
  for (const result of results) if (result.status === "rejected") throw result.reason;
}
