import type { ToolResultOutput } from "@ai-sdk/provider-utils";
import type { ModelMessage, ToolSet } from "ai";

import type { SessionProgramScope } from "../session/program/ports.js";
import type { AgentToolManifest } from "../tools/core/types.js";
import { freezeToolResultOutput } from "./ai-sdk-values.js";
import type { CodexOperationRegistry } from "./operation-registry.js";
import type { CodexToolRuntime, CodexExecutionHost } from "./orchestrator.js";
import type { AuthorizationMode } from "./policy/authorization-mode.js";
import type { CodexToolInvocation } from "./tools/invocation.js";

export interface CodexCallContext {
  readonly messages: readonly ModelMessage[];
  readonly catalogRevision: string;
  readonly policyRevision: string;
  readonly authorizationMode: AuthorizationMode;
  readonly policyReviewChangeId?: string;
}

export interface CodexToolRegistryHostInput {
  readonly tools: ToolSet;
  readonly manifests: readonly AgentToolManifest[];
  readonly operations: CodexOperationRegistry;
  readonly invocation: CodexToolInvocation;
  resolveContext(callId: string, scope: SessionProgramScope): Promise<CodexCallContext>;
  executionOptions(input: {
    readonly callId: string;
    readonly messages: readonly ModelMessage[];
    readonly signal?: AbortSignal;
  }): Record<string, unknown>;
}

function effectClass(manifest: AgentToolManifest): "read" | "write" | "destructive" | "unknown" {
  switch (manifest.policy.effect) {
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

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return value !== null && typeof value === "object" && Symbol.asyncIterator in value;
}

/** Host-neutral tool registry adapter. Product hosts supply only physical
 * invocation options, context bindings and read-only operation evidence. */
export class CodexToolRegistryHost implements CodexExecutionHost {
  constructor(private readonly input: CodexToolRegistryHostInput) {}

  async resolveCall(callId: string, scope: SessionProgramScope): Promise<CodexToolRuntime> {
    const call = scope.view.calls[callId];
    if (!call) throw new Error(`Call ${callId} does not exist`);
    const manifest = this.input.manifests.find((candidate) => candidate.name === call.capability.name);
    const definition = this.input.tools[call.capability.name] as
      | (ToolSet[string] & { execute?: (input: unknown, options: Record<string, unknown>) => unknown })
      | undefined;
    if (!manifest?.tool || !definition) {
      throw new Error(`Call ${callId} targets unavailable tool ${call.capability.name}`);
    }
    if (!definition.execute && call.executionOwner !== "client" && call.capability.name !== "request_permissions") {
      throw new Error(`Runtime Call ${callId} targets non-executable tool ${call.capability.name}`);
    }
    const context = await this.input.resolveContext(callId, scope);
    if (context.catalogRevision !== call.catalogRevision) {
      throw new Error(`Call ${callId} tool catalog changed after admission`);
    }
    const journalNative = manifest.policy.capability === "delegation";
    return {
      callId,
      toolName: call.capability.name,
      messages: context.messages,
      policyRevision: context.policyRevision,
      authorizationMode: context.authorizationMode,
      effectClass: effectClass(manifest),
      concurrency: manifest.planning.parallelizable === true ? "shared" : "exclusive",
      executionKind: journalNative ? "journal-native" : "physical",
      ...(context.policyReviewChangeId ? { policyReviewChangeId: context.policyReviewChangeId } : {}),
      invoke: async (value, permit, signal, dispatched) => {
        if (journalNative) throw new Error(`Journal-native Call ${callId} cannot enter physical execution`);
        const execute = definition.execute;
        if (!execute) throw new Error(`Client Call ${callId} must be settled by an Interaction response`);
        return this.input.operations.run(
          {
            operationId: permit.operationId,
            inputDigest: permit.actionDigest,
            hostCapabilityDigest: permit.hostCapabilityDigest,
            signal,
          },
          dispatched,
          async () => {
            const result = execute(structuredClone(value), {
              ...this.input.executionOptions({ callId, messages: context.messages, signal }),
              executionPermit: permit,
              codexToolInvocation: this.input.invocation,
            });
            let terminal: unknown;
            if (!isAsyncIterable(result)) terminal = await result;
            else for await (const output of result) terminal = output;
            try {
              const converted = definition.toModelOutput
                ? await definition.toModelOutput({ toolCallId: callId, input: value, output: terminal })
                : typeof terminal === "string"
                  ? { type: "text", value: terminal }
                  : { type: "json", value: terminal };
              return { output: terminal, modelOutput: freezeToolResultOutput(converted as ToolResultOutput) };
            } catch {
              return {
                output: terminal,
                modelOutput: freezeToolResultOutput({
                  type: "error-text",
                  value: "The tool returned, but its result could not be converted for the model.",
                }),
              };
            }
          },
        );
      },
      invokeJournal: journalNative
        ? async (value, signal) => {
            if (!definition.execute) throw new Error(`Journal-native Call ${callId} is not executable`);
            const result = definition.execute(
              structuredClone(value),
              this.input.executionOptions({ callId, messages: context.messages, signal }),
            );
            let terminal: unknown;
            if (!isAsyncIterable(result)) terminal = await result;
            else for await (const output of result) terminal = output;
            const converted = definition.toModelOutput
              ? await definition.toModelOutput({ toolCallId: callId, input: value, output: terminal })
              : typeof terminal === "string"
                ? ({ type: "text", value: terminal } satisfies ToolResultOutput)
                : ({ type: "json", value: terminal as never } satisfies ToolResultOutput);
            return { output: terminal, modelOutput: freezeToolResultOutput(converted as never) };
          }
        : undefined,
    };
  }

  async inspectEffect(effect: Parameters<CodexExecutionHost["inspectEffect"]>[0]) {
    return this.input.operations.inspect(effect);
  }
}
