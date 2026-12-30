import { executeTool, isExecutableTool, type ToolResultOutput } from "@ai-sdk/provider-utils";
import type { ModelMessage, Tool, ToolExecutionOptions, ToolSet, UIMessageChunk } from "ai";

import type { SessionView } from "#protocol/session-projection/tables.js";
import { normalizeToolJsonOutput } from "#shared/tool-output-serialization.js";

import { freezeToolResultOutput } from "../execution/ai-sdk-values.js";
import type { SessionProgramScope } from "../execution/session/turn-step-types.js";
import { boundToolModelOutput } from "../execution/tool-port/output-budget.js";
import type { HostTransitions } from "../harness/session-machine/host-transitions.js";
import { callModelRun } from "../protocol/session-projection/selectors.js";
import type { ModelCatalog } from "./core/loadout.js";
import { isToolOutcome, outcomeFromEmission, toolRunning } from "./core/outcome.js";
import type { AgentToolPolicy, RuntimeToolContext, RuntimeToolExecutionOptions } from "./core/types.js";
import type { OperationRegistry } from "./executed-tool-calls.js";
import type { ToolRuntime, ExecutionHost } from "./orchestrator.js";
import type { ToolInvocation } from "./runtimes/invocation.js";
import { programCall, programChildVisible } from "./workflow/harness.js";

export interface ToolRegistryHostInput {
  readonly catalog: ModelCatalog;
  readonly operations: OperationRegistry;
  readonly invocation: ToolInvocation;
  publishChunk(chunk: UIMessageChunk): void;
  messages(scope: SessionProgramScope, issuer: string, tools: ToolSet): Promise<readonly ModelMessage[]>;
  executionOptions(input: {
    readonly callId: string;
    readonly messages: ModelMessage[];
    readonly signal?: AbortSignal;
  }): ToolExecutionOptions<RuntimeToolContext>;
}

function effectClass(policy: AgentToolPolicy): "read" | "write" | "destructive" | "unknown" {
  switch (policy.effect) {
    case "none":
    case "read":
      return "read";
    case "add":
    case "update":
    case "write":
      return "write";
    case "destructive":
      return "destructive";
    default:
      return "unknown";
  }
}

/** Host-neutral tool registry adapter. Product hosts supply only physical
 * invocation options, context bindings and read-only operation evidence. */
export class ToolRegistryHost implements ExecutionHost {
  constructor(private readonly input: ToolRegistryHostInput) {}

  private issued?: { issuer: string; catalog: ReturnType<ModelCatalog["project"]> };

  supportsParallel(callId: string, view: SessionView) {
    const name = view.calls[callId]?.capability.name;
    return name !== undefined && this.input.catalog.manifest(name, view)?.planning.parallelizable === true;
  }

  async resolveCall(callId: string, scope: SessionProgramScope, execution: HostTransitions): Promise<ToolRuntime> {
    const call = scope.view.calls[callId];
    if (!call) throw new Error(`Call ${callId} does not exist`);
    const issuer = callModelRun(scope.view, call);
    if (!issuer || !scope.view.modelRuns[issuer]) throw new Error("Call is missing its issuing ModelRun");
    if (this.issued?.issuer !== issuer)
      this.issued = {
        issuer,
        catalog: this.input.catalog.project(scope.view, scope.view.modelRuns[issuer]!.introducedAt),
      };
    const issued = await this.issued.catalog;
    const manifest = issued.byName.get(call.capability.name);
    const parent = "callId" in call.owner ? scope.view.calls[call.owner.callId] : undefined;
    const visible = call.program
      ? await programChildVisible(scope.view, execution, call, parent, manifest, issued.manifests)
      : Object.hasOwn(issued.tools, call.capability.name);
    if (issued.digest !== call.catalogRevision || !visible) {
      throw new Error("Call is outside its issuing tool catalog");
    }
    const definition = (call.program ? manifest?.tool : issued.tools[call.capability.name]) as
      | Tool<unknown, unknown, RuntimeToolContext>
      | undefined;
    if (!manifest?.tool || !definition) {
      throw new Error(`Call ${callId} targets unavailable tool ${call.capability.name}`);
    }
    if (
      !manifest.policy.codeModeCaller &&
      !definition.execute &&
      call.executionOwner !== "client" &&
      call.capability.name !== "request_permissions"
    ) {
      throw new Error(`Runtime Call ${callId} targets non-executable tool ${call.capability.name}`);
    }
    const policy = manifest.policy;
    const journalNative =
      policy.source === "builtin" && (policy.capability === "delegation" || policy.codeModeCaller === true);
    const execute = async (
      value: unknown,
      signal?: AbortSignal,
      permit?: Parameters<NonNullable<ToolRuntime["invoke"]>>[1],
    ) => {
      if (!isExecutableTool(definition)) throw new Error("Client Call requires an Interaction result");
      const reportProgress = (progress: unknown) => {
        if (signal?.aborted || scope.signal?.aborted) return;
        this.input.publishChunk({
          type: "tool-output-available",
          toolCallId: callId,
          preliminary: true,
          output: outcomeFromEmission(toolRunning(progress)),
        });
      };
      const messages = call.program ? [] : await this.input.messages(scope, issuer, issued.tools);
      const options: RuntimeToolExecutionOptions<RuntimeToolContext> = {
        ...this.input.executionOptions({ callId, messages: [...messages], signal }),
        ...(parent && { parentCallId: parent.callId }),
        ...((policy.source === "mcp" || policy.source === "extension") && { reportProgress }),
        ...(permit && { executionPermit: permit, toolInvocation: this.input.invocation }),
      };
      let terminal: unknown;
      for await (const { type, output } of executeTool({ tool: definition, input: structuredClone(value), options })) {
        // The SDK also yields the last streamed value as preliminary. Only
        // explicit running snapshots may appear before the durable receipt.
        if (type === "final") terminal = output;
        else {
          signal?.throwIfAborted();
          if (isToolOutcome(output) && output.status === "running") reportProgress(output.progress);
        }
      }
      if (isToolOutcome(terminal) && terminal.status === "running") throw new Error("Missing terminal tool outcome");
      terminal = normalizeToolJsonOutput({
        boundary: "execute",
        output: terminal,
        toolCallId: callId,
        toolName: manifest.name,
      });
      if (call.program) return { output: terminal, modelOutput: freezeToolResultOutput({ type: "json", value: null }) };
      try {
        const converted = definition.toModelOutput
          ? await definition.toModelOutput({ toolCallId: callId, input: value, output: terminal })
          : typeof terminal === "string"
            ? { type: "text", value: terminal }
            : { type: "json", value: terminal };
        const receipt = converted as ToolResultOutput;
        const skill = policy.source === "skill";
        return {
          output: terminal,
          modelOutput: freezeToolResultOutput(skill ? receipt : boundToolModelOutput(receipt)),
        };
      } catch {
        return {
          output: terminal,
          modelOutput: freezeToolResultOutput({
            type: "error-text",
            value: "The tool returned, but its result could not be converted for the model.",
          }),
        };
      }
    };
    return {
      callId,
      toolName: call.capability.name,
      policyRevision: execution.policyRevision,
      authorizationMode: execution.authorizationMode,
      effectClass: effectClass(policy),
      invokeJournal: policy.codeModeCaller
        ? programCall(scope.view, execution, call, issued.manifests, definition)
        : journalNative
          ? execute
          : undefined,
      invoke: journalNative
        ? undefined
        : (value, permit, signal, dispatched) =>
            this.input.operations.run(
              {
                operationId: permit.operationId,
                inputDigest: permit.inputDigest,
                hostCapabilityDigest: permit.hostCapabilityDigest,
                signal,
              },
              dispatched,
              () => execute(value, signal, permit),
            ),
    };
  }

  async inspectEffect(effect: Parameters<ExecutionHost["inspectEffect"]>[0], scope: SessionProgramScope) {
    const attempt = scope.view.attempts[effect.attemptId];
    if (!attempt) throw new Error("Effect has no corresponding execution attempt");
    return this.input.operations.inspect(effect, attempt.plan.hostCapabilityDigest);
  }
}
